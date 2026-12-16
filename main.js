// main.js
const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] }
});

// ===== РАЗДАЧА СТАТИКИ =====
app.use(express.static('public'));
app.use('/img', express.static('img'));

// ===== VK ID OAuth =====
const VK_APP_ID = process.env.VK_APP_ID || 'ВАШ_APP_ID';
const VK_CLIENT_SECRET = process.env.VK_CLIENT_SECRET || 'ВАШ_ЗАЩИЩЁННЫЙ_КЛЮЧ';
const VK_REDIRECT_URI = process.env.VK_REDIRECT_URI
  || 'https://dice-server-51at.onrender.com/auth/vk/callback';

const vkSessions = new Map();

app.get('/auth/vk', (req, res) => {
  const state = crypto.randomBytes(32).toString('base64url');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256')
    .update(codeVerifier).digest('base64url');

  vkSessions.set(state, { codeVerifier, createdAt: Date.now() });

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: VK_APP_ID,
    scope: 'email',
    redirect_uri: VK_REDIRECT_URI,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256'
  });

  res.redirect(`https://id.vk.ru/authorize?${params}`);
});

app.get('/auth/vk/callback', async (req, res) => {
  const { code, state, device_id } = req.query;
  const session = vkSessions.get(state);
  if (!session) return res.status(400).send('Invalid state');

  vkSessions.delete(state);

  try {
    const tokenResp = await fetch('https://id.vk.ru/oauth2/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: VK_APP_ID,
        client_secret: VK_CLIENT_SECRET,
        code,
        code_verifier: session.codeVerifier,
        redirect_uri: VK_REDIRECT_URI,
        device_id: device_id || ''
      })
    });
    const tokenData = await tokenResp.json();

    if (tokenData.error) {
      console.error('VK token error', tokenData);
      return res.status(500).send('VK token exchange failed');
    }

    const userResp = await fetch('https://id.vk.ru/oauth2/user_info', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        access_token: tokenData.access_token,
        client_id: VK_APP_ID
      })
    });
    const userData = await userResp.json();

    if (!userData.user) {
      console.error('VK user info error', userData);
      return res.status(500).send('VK user info failed');
    }

    const vkUserName = [userData.user.first_name, userData.user.last_name]
      .filter(Boolean).join(' ') || 'Игрок VK';

    const vkUserId = String(userData.user.user_id);

    res.redirect(`/?vk_id=${encodeURIComponent(vkUserId)}&vk_name=${encodeURIComponent(vkUserName)}`);
  } catch (e) {
    console.error('VK auth error', e);
    res.status(500).send('VK auth failed');
  }
});

// ===== ИГРОВАЯ ЛОГИКА SOCKET.IO =====
const rooms = new Map();

io.on('connection', (socket) => {
  socket.on('join', ({ room, userId, userName }) => {
    if (!rooms.has(room)) {
      rooms.set(room, {
        state: {
          player1Id: null, player2Id: null,
          player1Name: null, player2Name: null,
          player1Roll: -1, player2Roll: -1,
          player1Dice: null, player2Dice: null,
          diceCount: 1, currentTurn: null, winner: null,
          roundsToWin: 3,
          player1Wins: 0,
          player2Wins: 0,
          matchWinner: null
        },
        sockets: new Set()
      });
    }
    const r = rooms.get(room);
    r.sockets.add(socket.id);
    socket.join(room);
    socket.data.room = room;
    socket.data.userId = userId;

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

  socket.on('roll', ({ values }) => {
    const room = socket.data.room;
    const r = rooms.get(room);
    if (!r || r.state.currentTurn !== socket.data.userId) return;
    if (r.state.matchWinner) return;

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
      if (r.state.player1Roll > r.state.player2Roll) {
        r.state.winner = 'player1';
        r.state.player1Wins++;
      } else if (r.state.player2Roll > r.state.player1Roll) {
        r.state.winner = 'player2';
        r.state.player2Wins++;
      } else {
        r.state.winner = 'draw';
      }

      if (r.state.player1Wins >= r.state.roundsToWin) {
        r.state.matchWinner = 'player1';
      } else if (r.state.player2Wins >= r.state.roundsToWin) {
        r.state.matchWinner = 'player2';
      }
    }

    io.to(room).emit('state', r.state);
  });

  socket.on('newRound', () => {
    const room = socket.data.room;
    const r = rooms.get(room);
    if (!r) return;

    if (r.state.matchWinner) {
      r.state.player1Wins = 0;
      r.state.player2Wins = 0;
      r.state.matchWinner = null;
      r.state.player1Roll = -1;
      r.state.player2Roll = -1;
      r.state.player1Dice = null;
      r.state.player2Dice = null;
      r.state.winner = null;
      r.state.currentTurn = r.state.player1Id;
      io.to(room).emit('state', r.state);
      return;
    }

    const prevWinner = r.state.winner;

    r.state.player1Roll = -1;
    r.state.player2Roll = -1;
    r.state.player1Dice = null;
    r.state.player2Dice = null;
    r.state.winner = null;

    if (prevWinner === 'player1') {
      r.state.currentTurn = r.state.player1Id;
    } else if (prevWinner === 'player2') {
      r.state.currentTurn = r.state.player2Id;
    } else {
      r.state.currentTurn = r.state.player1Id;
    }

    io.to(room).emit('state', r.state);
  });

  socket.on('diceCount', ({ count }) => {
    const room = socket.data.room;
    const r = rooms.get(room);
    if (!r) return;
    r.state.diceCount = Math.max(1, Math.min(6, count));
    io.to(room).emit('state', r.state);
  });

  socket.on('roundsToWin', ({ count }) => {
    const room = socket.data.room;
    const r = rooms.get(room);
    if (!r) return;
    r.state.roundsToWin = Math.max(1, Math.min(9, count));
    r.state.player1Wins = 0;
    r.state.player2Wins = 0;
    r.state.matchWinner = null;
    r.state.player1Roll = -1;
    r.state.player2Roll = -1;
    r.state.player1Dice = null;
    r.state.player2Dice = null;
    r.state.winner = null;
    r.state.currentTurn = r.state.player1Id;
    io.to(room).emit('state', r.state);
  });

  socket.on('disconnect', () => {
    const room = socket.data.room;
    if (room && rooms.has(room)) {
      rooms.get(room).sockets.delete(socket.id);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
});
