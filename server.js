
'use strict';

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const WebSocket = require('ws');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server, maxPayload: 4096 });
const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

app.disable('x-powered-by');
app.use(express.static(PUBLIC_DIR, { etag: true, maxAge: '1h' }));
app.get('/healthz', (_req, res) => res.status(200).json({ ok: true, game: 'Pixel War' }));
app.get('*', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));

const rooms = new Map();
const MAX_PLAYERS_PER_ROOM = 12;
const ARENA_W = 1100;
const ARENA_H = 720;
const PLAYER_RADIUS = 14;
const PLAYER_SPEED = 4.25;

const COLORS = [
  '#55d6ff', '#ff7c8a', '#b58cff', '#ffd166',
  '#70e1a1', '#ff9b57', '#6ea8ff', '#ff82d2',
  '#a8e063', '#f5a6ff'
];

const obstacles = [
  { x: 145, y: 125, w: 150, h: 62, kind: 'crate' },
  { x: 430, y: 95, w: 95, h: 130, kind: 'pillar' },
  { x: 790, y: 130, w: 170, h: 58, kind: 'crate' },
  { x: 215, y: 350, w: 105, h: 145, kind: 'pillar' },
  { x: 500, y: 310, w: 150, h: 72, kind: 'crate' },
  { x: 820, y: 390, w: 115, h: 145, kind: 'pillar' },
  { x: 430, y: 565, w: 185, h: 55, kind: 'crate' }
];

function cleanText(value, maxLength, fallback = '') {
  if (typeof value !== 'string') return fallback;

  const result = value
    .replace(/[<>\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, maxLength);

  return result || fallback;
}

function randomSpawn() {
  for (let attempt = 0; attempt < 80; attempt++) {
    const x = 35 + Math.random() * (ARENA_W - 70);
    const y = 35 + Math.random() * (ARENA_H - 70);

    const blocked = obstacles.some(o =>
      x + PLAYER_RADIUS > o.x - 8 &&
      x - PLAYER_RADIUS < o.x + o.w + 8 &&
      y + PLAYER_RADIUS > o.y - 8 &&
      y - PLAYER_RADIUS < o.y + o.h + 8
    );

    if (!blocked) return { x, y };
  }

  return { x: 70, y: 70 };
}

function getRoom(code) {
  let room = rooms.get(code);

  if (!room) {
    room = {
      players: new Map(),
      bullets: [],
      medkits: [],
      nextMedkitAt: Date.now() + 7000
    };

    rooms.set(code, room);
  }

  return room;
}

function send(ws, message) {
  if (
    ws.readyState === WebSocket.OPEN &&
    ws.bufferedAmount < 1000000
  ) {
    ws.send(JSON.stringify(message));
  }
}

function broadcast(roomCode, message) {
  for (const client of wss.clients) {
    if (
      client.readyState === WebSocket.OPEN &&
      client.roomCode === roomCode
    ) {
      send(client, message);
    }
  }
}

function leaveRoom(ws) {
  if (!ws.roomCode || !ws.playerId) return;

  const code = ws.roomCode;
  const room = rooms.get(code);

  if (room) {
    const player = room.players.get(ws.playerId);

    room.players.delete(ws.playerId);
    room.bullets = room.bullets.filter(
      bullet => bullet.owner !== ws.playerId
    );

    if (player) {
      broadcast(code, {
        type: 'feed',
        text: `${player.name} از اتاق خارج شد`
      });
    }

    if (room.players.size === 0) {
      rooms.delete(code);
    }
  }

  ws.roomCode = null;
  ws.playerId = null;
}

function intersectsObstacle(x, y, radius = PLAYER_RADIUS) {
  return obstacles.some(o =>
    x + radius > o.x &&
    x - radius < o.x + o.w &&
    y + radius > o.y &&
    y - radius < o.y + o.h
  );
}

function randomMedkit() {
  const p = randomSpawn();

  return {
    id: crypto.randomUUID(),
    x: p.x,
    y: p.y,
    expiresAt: Date.now() + 18000
  };
}

function respawn(player) {
  const p = randomSpawn();

  player.x = p.x;
  player.y = p.y;
  player.hp = 100;
  player.input = {};
  player.invulnerableUntil = Date.now() + 1800;
}

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.lastChatAt = 0;

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', raw => {
    let msg;

    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'join') {
      leaveRoom(ws);

      const roomCode = cleanText(msg.room, 12)
        .toUpperCase()
        .replace(/[^A-Z0-9_-]/g, '');

      const name = cleanText(msg.name, 16, 'بازیکن');

      if (!roomCode) {
        return send(ws, {
          type: 'error',
          message: 'کد اتاق معتبر نیست.'
        });
      }

      const room = getRoom(roomCode);

      if (room.players.size >= MAX_PLAYERS_PER_ROOM) {
        return send(ws, {
          type: 'error',
          message: 'ظرفیت این اتاق تکمیل است.'
        });
      }

      const id = crypto.randomUUID();
      const p = randomSpawn();

      const player = {
        id,
        name,
        x: p.x,
        y: p.y,
        angle: 0,
        hp: 100,
        score: 0,
        kills: 0,
        deaths: 0,
        streak: 0,
        color: COLORS[Math.floor(Math.random() * COLORS.length)],
        input: {},
        aimX: p.x + 1,
        aimY: p.y,
        lastShot: 0,
        invulnerableUntil: Date.now() + 1800
      };

      room.players.set(id, player);

      ws.roomCode = roomCode;
      ws.playerId = id;

      send(ws, {
        type: 'welcome',
        id,
        room: roomCode,
        arena: {
          width: ARENA_W,
          height: ARENA_H
        },
        obstacles
      });

      broadcast(roomCode, {
        type: 'feed',
        text: `${name} وارد اتاق شد`
      });

      return;
    }

    if (msg.type === 'input' && ws.roomCode && ws.playerId) {
      const room = rooms.get(ws.roomCode);
      const player = room && room.players.get(ws.playerId);

      if (!player) return;

      player.input = {
        up: msg.up === true,
        down: msg.down === true,
        left: msg.left === true,
        right: msg.right === true,
        shoot: msg.shoot === true
      };

      if (
        msg.aim &&
        Number.isFinite(msg.aim.x) &&
        Number.isFinite(msg.aim.y)
      ) {
        player.aimX = Math.max(0, Math.min(ARENA_W, msg.aim.x));
        player.aimY = Math.max(0, Math.min(ARENA_H, msg.aim.y));
      }

      return;
    }

    if (msg.type === 'chat' && ws.roomCode && ws.playerId) {
      const now = Date.now();

      if (now - ws.lastChatAt < 750) return;

      const room = rooms.get(ws.roomCode);
      const player = room && room.players.get(ws.playerId);
      const text = cleanText(msg.text, 180);

      if (!player || !text) return;

      ws.lastChatAt = now;

      broadcast(ws.roomCode, {
        type: 'chat',
        name: player.name,
        text,
        at: now
      });
    }
  });

  ws.on('close', () => leaveRoom(ws));
  ws.on('error', () => leaveRoom(ws));
});

function updateRoom(room, now) {
  for (const player of room.players.values()) {
    let dx =
      (player.input.right ? 1 : 0) -
      (player.input.left ? 1 : 0);

    let dy =
      (player.input.down ? 1 : 0) -
      (player.input.up ? 1 : 0);

    if (dx && dy) {
      dx *= Math.SQRT1_2;
      dy *= Math.SQRT1_2;
    }

    const nx = Math.max(
      PLAYER_RADIUS,
      Math.min(ARENA_W - PLAYER_RADIUS, player.x + dx * PLAYER_SPEED)
    );

    const ny = Math.max(
      PLAYER_RADIUS,
      Math.min(ARENA_H - PLAYER_RADIUS, player.y + dy * PLAYER_SPEED)
    );

    if (!intersectsObstacle(nx, player.y)) player.x = nx;
    if (!intersectsObstacle(player.x, ny)) player.y = ny;

    player.angle = Math.atan2(
      player.aimY - player.y,
      player.aimX - player.x
    );

    if (
      player.input.shoot &&
      now - player.lastShot >= 240 &&
      room.bullets.length < 180
    ) {
      player.lastShot = now;

      const vx = Math.cos(player.angle) * 9.2;
      const vy = Math.sin(player.angle) * 9.2;

      room.bullets.push({
        x: player.x + Math.cos(player.angle) * 19,
        y: player.y + Math.sin(player.angle) * 19,
        vx,
        vy,
        owner: player.id,
        color: player.color,
        life: 100,
        tailX: player.x,
        tailY: player.y
      });
    }
  }

  const nextBullets = [];

  for (const bullet of room.bullets) {
    bullet.tailX = bullet.x;
    bullet.tailY = bullet.y;

    bullet.x += bullet.vx;
    bullet.y += bullet.vy;
    bullet.life -= 1;

    if (
      bullet.life <= 0 ||
      bullet.x < 0 ||
      bullet.x > ARENA_W ||
      bullet.y < 0 ||
      bullet.y > ARENA_H
    ) {
      continue;
    }

    if (intersectsObstacle(bullet.x, bullet.y, 4)) continue;

    let consumed = false;

    for (const target of room.players.values()) {
      if (
        target.id === bullet.owner ||
        now < target.invulnerableUntil
      ) {
        continue;
      }

      if (
        Math.hypot(target.x - bullet.x, target.y - bullet.y) <
        PLAYER_RADIUS + 3
      ) {
        target.hp -= 25;
        consumed = true;

        if (target.hp <= 0) {
          const attacker = room.players.get(bullet.owner);

          target.deaths += 1;
          target.streak = 0;

          if (attacker) {
            attacker.score += 1;
            attacker.kills += 1;
            attacker.streak += 1;

            broadcastForKill(
              room,
              attacker.name,
              target.name,
              attacker.streak
            );
          }

          respawn(target);
        }

        break;
      }
    }

    if (!consumed) nextBullets.push(bullet);
  }

  room.bullets = nextBullets;

  room.medkits = room.medkits.filter(
    medkit => medkit.expiresAt > now
  );

  if (now >= room.nextMedkitAt && room.medkits.length < 3) {
    room.medkits.push(randomMedkit());

    room.nextMedkitAt =
      now + 11000 + Math.random() * 7000;
  }

  for (const medkit of [...room.medkits]) {
    const player = [...room.players.values()].find(
      p =>
        p.hp < 100 &&
        Math.hypot(p.x - medkit.x, p.y - medkit.y) < 25
    );

    if (player) {
      player.hp = Math.min(100, player.hp + 40);

      room.medkits = room.medkits.filter(
        m => m.id !== medkit.id
      );

      broadcastForHeal(room, player.name);
    }
  }
}

function broadcastForKill(room, attacker, target, streak) {
  const text = streak >= 3
    ? `🔥 ${attacker}، ${target} را گرفت! زنجیره ${streak} تایی!`
    : `🎯 ${attacker} بر ${target} پیروز شد`;

  for (const client of wss.clients) {
    if (
      client.readyState === WebSocket.OPEN &&
      client.roomCode &&
      rooms.get(client.roomCode) === room
    ) {
      send(client, {
        type: 'feed',
        text
      });
    }
  }
}

function broadcastForHeal(room, name) {
  for (const client of wss.clients) {
    if (
      client.readyState === WebSocket.OPEN &&
      client.roomCode &&
      rooms.get(client.roomCode) === room
    ) {
      send(client, {
        type: 'feed',
        text: `💚 ${name} بسته سلامتی را برداشت`
      });
    }
  }
}

setInterval(() => {
  const now = Date.now();

  for (const [code, room] of rooms) {
    updateRoom(room, now);

    const players = {};

    for (const [id, p] of room.players) {
      players[id] = {
        x: p.x,
        y: p.y,
        angle: p.angle,
        hp: p.hp,
        score: p.score,
        kills: p.kills,
        deaths: p.deaths,
        streak: p.streak,
        name: p.name,
        color: p.color,
        invulnerable: now < p.invulnerableUntil
      };
    }

    const payload = {
      type: 'state',
      players,
      bullets: room.bullets.map(
        ({ x, y, tailX, tailY, color }) => ({
          x,
          y,
          tailX,
          tailY,
          color
        })
      ),
      medkits: room.medkits.map(
        ({ id, x, y }) => ({
          id,
          x,
          y
        })
      )
    };

    const serialized = JSON.stringify(payload);

    for (const client of wss.clients) {
      if (
        client.readyState === WebSocket.OPEN &&
        client.roomCode === code &&
        client.bufferedAmount < 1000000
      ) {
        client.send(serialized);
      }
    }
  }
}, 50);

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }

    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

wss.on('close', () => clearInterval(heartbeat));

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Pixel War is running on port ${PORT}`);
});
