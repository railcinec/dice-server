// main.js
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] }
});

// ---------- ХРАНИЛИЩЕ В ПАМЯТИ ----------
const rooms = new Map();          // roomId -> { state, sockets: Set }
const users = new Map();          // userId -> { userId, userName }
const friends = new Map();        // userId -> Set<friendId>

// ---------- SOCKET.IO ----------
io.on('connection', (socket) => {

  // ---------- ПОДКЛЮЧЕНИЕ К КОМНАТЕ ----------
  socket.on('join', ({ room, userId, userName }) => {
    if (!rooms.has(room)) {
      rooms.set(room, {
        state: {
          player1Id: null, player2Id: null,
          player1Name: null, player2Name: null,
          player1Roll: -1, player2Roll: -1,
          player1Dice: null, player2Dice: null,
          diceCount: 1, currentTurn: null, winner: null
        },
        sockets: new Set()
      });
    }

    const r = rooms.get(room);
    r.sockets.add(socket.id);
    socket.join(room);
    socket.data.room = room;
    socket.data.userId = userId;

    // Сохраняем пользователя в глобальный список
    users.set(userId, { userId, userName });

    if (!r.state.player1Id) {
      r.state.player1Id = userId;
      r.state.player1Name = userName;
      r.state.currentTurn = userId;
    } else if (!r.state.player2Id && userId !== r.state.player1Id) {
      r.state.player2Id = userId;
      r.state.player2Name = userName;
    }

    io.to(room).emit('state', r.state);
  });

  // ---------- БРОСОК КУБИКОВ ----------
  socket.on('roll', ({ values }) => {
    const room = socket.data.room;
    const r = rooms.get(room);
    if (!r || r.state.currentTurn !== socket.data.userId) return;

    const sum = values.reduce((a, b) => a + b, 0);

    if (socket.data.userId === r.state.player1Id) {
      r.state.player1Roll = sum;
      r.state.player1Dice = values;
      if (r.state.player2Id) r.state.currentTurn = r.state.player2Id;
    } else {
      r.state.player2Roll = sum;
      r.state.player2Dice = values;
      if (r.state.player1Id) r.state.currentTurn = r.state.player1Id;
    }

    if (r.state.player1Roll > 0 && r.state.player2Roll > 0) {
      if (r.state.player1Roll > r.state.player2Roll) r.state.winner = 'player1';
      else if (r.state.player2Roll > r.state.player1Roll) r.state.winner = 'player2';
      else r.state.winner = 'draw';
    }

    io.to(room).emit('state', r.state);
  });

  // ---------- НОВЫЙ РАУНД ----------
  socket.on('newRound', () => {
    const room = socket.data.room;
    const r = rooms.get(room);
    if (!r) return;

    r.state.player1Roll = -1;
    r.state.player2Roll = -1;
    r.state.player1Dice = null;
    r.state.player2Dice = null;
    r.state.winner = null;
    r.state.currentTurn = r.state.player1Id;

    io.to(room).emit('state', r.state);
  });

  // ---------- КОЛИЧЕСТВО КУБИКОВ ----------
  socket.on('diceCount', ({ count }) => {
    const room = socket.data.room;
    const r = rooms.get(room);
    if (!r) return;

    r.state.diceCount = Math.max(1, Math.min(6, count));
    io.to(room).emit('state', r.state);
  });

  // ---------- СПИСОК ВСЕХ ПОЛЬЗОВАТЕЛЕЙ ----------
  socket.on('getUsers', () => {
    socket.emit('users', Array.from(users.values()));
  });

  // ---------- ДОБАВИТЬ В ДРУЗЬЯ ----------
  // ---------- ДОБАВИТЬ В ДРУЗЬЯ (взаимно) ----------
  socket.on('addFriend', ({ userId, friendId }) => {
    if (!userId || !friendId || userId === friendId) return;

    // Добавляем friendId в друзья userId
    if (!friends.has(userId)) friends.set(userId, new Set());
    friends.get(userId).add(friendId);

    // Добавляем userId в друзья friendId (взаимно)
    if (!friends.has(friendId)) friends.set(friendId, new Set());
    friends.get(friendId).add(userId);

    // Уведомляем отправителя
    const list1 = Array.from(friends.get(userId));
    socket.emit('friends', { userId, friends: list1 });

    // Уведомляем второго игрока, если он онлайн
    // Ищем все сокеты, у которых socket.data.userId === friendId
    for (const [id, s] of io.sockets.sockets) {
      if (s.data && s.data.userId === friendId) {
        const list2 = Array.from(friends.get(friendId));
        s.emit('friends', { userId: friendId, friends: list2 });
      }
    }
  });

  // ---------- ПОЛУЧИТЬ СПИСОК ДРУЗЕЙ ----------
  socket.on('getFriends', ({ userId }) => {
    if (!userId) return;

    const set = friends.get(userId);
    const list = set ? Array.from(set) : [];
    socket.emit('friends', { userId, friends: list });
  });

  // ---------- ОТКЛЮЧЕНИЕ ----------
  socket.on('disconnect', () => {
    const room = socket.data.room;
    if (room && rooms.has(room)) {
      rooms.get(room).sockets.delete(socket.id);
    }
  });
});

// ---------- ЗАПУСК ----------
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
});
