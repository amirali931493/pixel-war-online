'use strict';

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const WebSocket = require('ws');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });
const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

app.use(express.static(PUBLIC_DIR));
app.get('/healthz', (_req, res) => res.status(200).send('ok'));
app.get('*', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

const rooms = new Map();
const MAX_PLAYERS_PER_ROOM = 12;
const ARENA_W = 800;
const ARENA_H = 500;
const obstacles = [
  [120, 100, 70, 30], [570, 130, 80, 30], [330, 350, 100, 35],
  [90, 390, 45, 45], [670, 360, 45, 45]
];

function cleanText(value, maxLength, fallback) {
  if (typeof value !== 'string') return fallback;
  const result = value.replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, maxLength);
  return result || fallback;
}

function randomSpawn() {
  for (let attempt = 0; attempt < 40; attempt++) {
    const x = 25 + Math.random() * (ARENA_W - 50);
    const y = 25 + Math.random() * (ARENA_H - 50);
    const blocked = obstacles.some(([ox, oy, ow, oh]) =>
      x > ox - 18 && x < ox + ow + 18 && y > oy - 18 && y < oy + oh + 18
    );
    if (!blocked) return { x, y };
  }
  return { x: 50 + Math.random() * 700, y: 50 + Math.random() * 400 };
}

function getRoom(code) {
  let room = rooms.get(code);
  if (!room) {
    room = { players: new Map(), bullets: [] };
    rooms.set(code, room);
  }
  return room;
}

function send(ws, message) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function leaveRoom(ws) {
  if (!ws.roomCode || !ws.playerId) return;
  const room = rooms.get(ws.roomCode);
  if (room) {
    room.players.delete(ws.playerId);
    room.bullets = room.bullets.filter(b => b.owner !== ws.playerId);
    if (room.players.size === 0) rooms.delete(ws.roomCode);
  }
  ws.roomCode = null;
  ws.playerId = null;
}

function intersectsObstacle(x, y, radius = 10) {
  return obstacles.some(([ox, oy, ow, oh]) =>
    x + radius > ox && x - radius < ox + ow &&
    y + radius > oy && y - radius < oy + oh
  );
}

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', raw => {
    let msg;
    try {
      if (raw.length > 4096) return;
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'join') {
      leaveRoom(ws);
      const roomCode = cleanText(msg.room, 12, '').toUpperCase().replace(/[^A-Z0-9_-]/g, '');
      const name = cleanText(msg.name, 16, 'بازیکن');
      if (!roomCode) {
        send(ws, { type: 'error', message: 'کد اتاق معتبر نیست' });
        return;
      }
      const room = getRoom(roomCode);
      if (room.players.size >= MAX_PLAYERS_PER_ROOM) {
        send(ws, { type: 'error', message: 'ظرفیت این اتاق تکمیل است' });
        return;
      }
      const id = crypto.randomUUID();
      const spawn = randomSpawn();
      const player = {
        id, name, x: spawn.x, y: spawn.y, angle: 0,
        hp: 100, score: 0, input: {}, aimX: spawn.x + 1,
        aimY: spawn.y, lastShot: 0
      };
      room.players.set(id, player);
      ws.roomCode = roomCode;
      ws.playerId = id;
      send(ws, { type: 'welcome', id });
      return;
    }

    if (msg.type === 'input' && ws.roomCode && ws.playerId) {
      const room = rooms.get(ws.roomCode);
      const player = room && room.players.get(ws.playerId);
      if (!player) return;
      const input = msg;
      player.input = {
        up: input.up === true, down: input.down === true,
        left: input.left === true, right: input.right === true,
        shoot: input.shoot === true
      };
      if (input.aim && Number.isFinite(input.aim.x) && Number.isFinite(input.aim.y)) {
        player.aimX = Math.max(0, Math.min(ARENA_W, input.aim.x));
        player.aimY = Math.max(0, Math.min(ARENA_H, input.aim.y));
      }
    }
  });

  ws.on('close', () => leaveRoom(ws));
  ws.on('error', () => leaveRoom(ws));
});

function respawn(player) {
  const spawn = randomSpawn();
  player.x = spawn.x;
  player.y = spawn.y;
  player.hp = 100;
  player.input = {};
}

function updateRoom(room, now) {
  for (const player of room.players.values()) {
    let dx = (player.input.right ? 1 : 0) - (player.input.left ? 1 : 0);
    let dy = (player.input.down ? 1 : 0) - (player.input.up ? 1 : 0);
    if (dx && dy) { dx *= Math.SQRT1_2; dy *= Math.SQRT1_2; }
    const nx = Math.max(12, Math.min(ARENA_W - 12, player.x + dx * 3.4));
    const ny = Math.max(12, Math.min(ARENA_H - 12, player.y + dy * 3.4));
    if (!intersectsObstacle(nx, player.y)) player.x = nx;
    if (!intersectsObstacle(player.x, ny)) player.y = ny;
    player.angle = Math.atan2(player.aimY - player.y, player.aimX - player.x);

    if (player.input.shoot && now - player.lastShot >= 220 && room.bullets.length < 160) {
      player.lastShot = now;
      room.bullets.push({
        x: player.x + Math.cos(player.angle) * 18,
        y: player.y + Math.sin(player.angle) * 18,
        vx: Math.cos(player.angle) * 8,
        vy: Math.sin(player.angle) * 8,
        owner: player.id,
        life: 70
      });
    }
  }

  const nextBullets = [];
  for (const bullet of room.bullets) {
    bullet.x += bullet.vx;
    bullet.y += bullet.vy;
    bullet.life -= 1;
    if (bullet.life <= 0 || bullet.x < 0 || bullet.x > ARENA_W || bullet.y < 0 || bullet.y > ARENA_H) continue;
    if (intersectsObstacle(bullet.x, bullet.y, 3)) continue;

    let hit = false;
    for (const target of room.players.values()) {
      if (target.id === bullet.owner) continue;
      if (Math.hypot(target.x - bullet.x, target.y - bullet.y) < 14) {
        target.hp -= 34;
        hit = true;
        if (target.hp <= 0) {
          const attacker = room.players.get(bullet.owner);
          if (attacker) attacker.score += 1;
          respawn(target);
        }
        break;
      }
    }
    if (!hit) nextBullets.push(bullet);
  }
  room.bullets = nextBullets;
}

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    updateRoom(room, now);
    const players = {};
    for (const [id, p] of room.players) {
      players[id] = { x: p.x, y: p.y, angle: p.angle, hp: p.hp, score: p.score, name: p.name };
    }
    const payload = JSON.stringify({
      type: 'state', players,
      bullets: room.bullets.map(({ x, y }) => ({ x, y }))
    });
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN && client.roomCode === code) client.send(payload);
    }
  }
}, 50);

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

wss.on('close', () => clearInterval(heartbeat));
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Pixel War is running on port ${PORT}`);
});
