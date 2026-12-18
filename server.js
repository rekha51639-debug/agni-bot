'use strict';
const path = require('path');
const fs = require('fs');
const { Authflow } = require('prismarine-auth');

const DATA_DIR = path.resolve(process.env.DATA_DIR || './data');
const CACHE_DIR = path.resolve(process.env.AUTH_CACHE_DIR || path.join(DATA_DIR, 'auth-cache'));
const RECORD_FILE = path.join(DATA_DIR, 'auth.json');
const PROFILE_URL = 'https://profile.xboxlive.com/users/me/profile/settings?settings=Gamertag,GameDisplayPicRaw';

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });

const auth = {
  status: 'idle', gamertag: null, xuid: null, avatar: null,
  deviceCode: null, error: null, flow: null, busy: false, linkedAt: null
};

function authSnapshot() {
  return {
    status: auth.status, gamertag: auth.gamertag, xuid: auth.xuid,
    avatar: auth.avatar, deviceCode: auth.deviceCode,
    error: auth.error, linkedAt: auth.linkedAt
  };
}

function restoreAuth() {
  try {
    const xbl = await auth.flow.getXboxToken();
    auth.xuid = xbl.userXUID || null;
    try {
      const res = await fetch(PROFILE_URL, {
        headers: {
          Authorization: 'XBL3.0 x=' + xbl.userHash + ';' + xbl.XSTSToken,
          'x-xbl-contract-version': '2',
          Accept: 'application/json'
        }
      });
      if (res.ok) {
        const body = await res.json();
        const users = body && body.profileUsers;
        const settings = users && users[0] ? users[0].settings || [] : [];
        const tag = settings.find(function (s) { return s.id === 'Gamertag'; });
        const pic = settings.find(function (s) { return s.id === 'GameDisplayPicRaw'; });
        auth.gamertag = tag ? tag.value : null;
        auth.avatar = pic ? pic.value : null;
      }
    } catch (e) {}
    if (!auth.gamertag) auth.gamertag = 'XUID ' + (auth.xuid || 'unknown');
    auth.status = 'linked';
    auth.deviceCode = null;
    auth.error = null;
    auth.linkedAt = new Date().toISOString();
    try {
      fs.writeFileSync(RECORD_FILE, JSON.stringify({
        gamertag: auth.gamertag, xuid: auth.xuid,
        avatar: auth.avatar, linkedAt: auth.linkedAt
      }, null, 2), { mode: 0o600 });
    } catch (e) {}
  } catch (err) {
    auth.status = 'error';
    auth.error = (err && err.message) || 'Microsoft sign-in failed.';
    auth.deviceCode = null;
  } finally {
    auth.busy = false;
  }
}

async function beginDeviceCode() {
  if (auth.status === 'linked') {
    const e = new Error('An Xbox account is already linked. Disconnect it first.');
    e.statusCode = 409;
    throw e;
  }
  if (auth.busy) return authSnapshot();
  auth.status = 'pending';
  auth.error = null;
  auth.deviceCode = null;
  auth.busy = true;
  auth.flow = new Authflow('agni-bot-main', CACHE_DIR, {
    flow: 'msal',
    authTitle: 'AGNI BOT',
    deviceType: 'Nintendo',
    onMsaCode: function (data) {
      auth.deviceCode = {
        userCode: data.user_code,
        verificationUri: data.verification_uri,
        expiresIn: data.expires_in,
        expiresAt: Date.now() + (data.expires_in || 900) * 1000,
        message: data.message
      };
      auth.status = 'awaiting-user';
    }
  });
  completeLink();
  await new Promise(function (r) { setTimeout(r, 1500); });
  return authSnapshot();
}

async function disconnectAuth() {
  auth.status = 'idle';
  auth.gamertag = null;
  auth.xuid = null;
  auth.avatar = null;
  auth.deviceCode = null;
  auth.error = null;
  auth.flow = null;
  auth.busy = false;
  auth.linkedAt = null;
  try {
    const entries = await fs.promises.readdir(CACHE_DIR);
    for (const name of entries) {
      await fs.promises.rm(path.join(CACHE_DIR, name), { recursive: true, force: true });
    }
  } catch (e) {}
  try { await fs.promises.rm(RECORD_FILE, { force: true }); } catch (e) {}
  return authSnapshot();
  }

module.exports = { auth,authSnapshot, restoreAuth,beginDeviceCode, disconnectAuth, CACHE_DIR };
'use strict';
const { createClient } = require('bedrock-protocol');
const { auth, CACHE_DIR } = require('./auth');

const MC_HOST = process.env.MC_HOST || 'play.lbsg.net';
const MC_PORT = Number(process.env.MC_PORT || 19132);
const MC_VERSION = process.env.MC_VERSION || undefined;

const logs = [];
let broadcast = function () {};
function setBroadcast(fn) { broadcast = fn; }

function pushLog(level, message) {
  const entry = { level: level, message: message, at: new Date().toISOString() };
  logs.push(entry);
  if (logs.length > 400) logs.shift();
  broadcast('log', entry);
  return entry;
}

const bot = {
  client: null, status: 'idle', error: null,
  connectedAt: null, position: null, players: new Set()
};

function botSnapshot() {
  return {
    status: bot.status,
    online: bot.status === 'connected',
    error: bot.error,
    connectedAt: bot.connectedAt,
    uptimeSeconds: bot.connectedAt ? Math.floor((Date.now() - bot.connectedAt) / 1000) : 0,
    botName: auth.gamertag || null,
    position: bot.position,
    players: Array.from(bot.players),
    server: {
      host: MC_HOST, port: MC_PORT,
      version: MC_VERSION || 'auto', edition: 'Minecraft Bedrock'
    },
    logs: logs.slice(-80)
  };
}

function emitState() { broadcast('bot-state', botSnapshot()); }

function wire(client) {
  client.on('connect', function () {
    pushLog('info', 'TCP session established. Negotiating RakNet handshake...');
    emitState();
  });
  client.on('spawn', function () {
    bot.status = 'connected';
    bot.connectedAt = Date.now();
    bot.error = null;
    pushLog('success', 'Bot spawned on ' + MC_HOST + '.');
    emitState();
  });
  client.on('start_game', function (packet) {
    const p = packet && packet.player_position;

if (p) {
      bot.position = { x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) };
      emitState();
    }
  });
  client.on('player_list', function (packet) {
    const recs = packet && packet.records && packet.records.records;
    if (!recs) return;
    if (packet.records.type === 'add') {
      recs.forEach(function (r) { bot.players.add(r.username || r.gamertag || 'unknown'); });
    }
    if (packet.records.type === 'remove') {
      recs.forEach(function (r) { bot.players.delete(r.username || r.gamertag || 'unknown'); });
    }
    emitState();
  });
});
  client.on('text', function (packet) {
    const body = (packet && packet.message) || '';
    if (body) pushLog('chat', String(body).slice(0, 300));
  });
  client.on('kick', function (packet) {
    pushLog('error', 'Kicked by server: ' + ((packet && packet.message) || 'no reason given'));
  });
  client.on('error', function (err) {
    bot.status = 'error';
    bot.error = (err && err.message) || 'Connection error.';
    pushLog('error', bot.error);
    emitState();
  });
  client.on('close', function () {
    const was = bot.status === 'connected';
    bot.status = 'idle';
    bot.connectedAt = null;
    bot.position = null;
    bot.players.clear();
    bot.client = null;
    pushLog('info', was ? 'Connection closed.' : 'Connection attempt ended.');
    emitState();
    });
}

async function startBot() {
  if (bot.status === 'connecting' || bot.status === 'connected') {
    const e = new Error('The bot is already running.');
    e.statusCode = 409;
    throw e;
  }
  if (auth.status !== 'linked') {
    const e = new Error('No Xbox account linked. Connect an account first.');
    e.statusCode = 400;
    throw e;
  }
  bot.status = 'connecting';
  bot.error = null;
  bot.position = null;
  bot.players.clear();
  pushLog('info', 'Connecting to ' + MC_HOST + ':' + MC_PORT + ' ...');
  emitState();
  try {
    bot.client = createClient({
      host: MC_HOST,
      port: MC_PORT,
      username: auth.gamertag,
      auth: 'microsoft',
      profilesFolder: CACHE_DIR,
      version: MC_VERSION,
      offline: false,
      connectTimeout: 25000,
      onMsaCode: function (data) {
        pushLog('warn', 'Microsoft re-auth required - code ' + data.user_code + ' at ' + data.verification_uri);
      }
    });
  } catch (err) {
    bot.status = 'error';
    bot.error = (err && err.message) || 'Failed to create the client.';
    pushLog('error', bot.error);
    emitState();
    throw err;
  }
  wire(bot.client);
  return botSnapshot();
  }
async function stopBot() {
  if (!bot.client) {
    bot.status = 'idle';
    emitState();
    return botSnapshot();
  }
  bot.status = 'disconnecting';
  pushLog('info', 'Disconnecting...');
  emitState();
  const client = bot.client;
  try {
    if (typeof client.disconnect === 'function') client.disconnect();
    else if (typeof client.close === 'function') client.close();
  } catch (e) {}
  await new Promise(function (r) { setTimeout(r, 400); });
  bot.client = null;
  bot.status = 'idle';
  bot.connectedAt = null;
  bot.position = null;
  bot.players.clear();
  pushLog('info', 'Bot stopped.');
  emitState();
  return botSnapshot();
}
module.exports = { bot, botSnapshot, startBot, stopBot, pushLog, setBroadcast, logs };
'use strict';
const crypto = require('crypto');
const express = require('express');
const { auth, authSnapshot, restoreAuth, beginDeviceCode, disconnectAuth } = require('./auth');
const { bot, botSnapshot, startBot, stopBot, pushLog, setBroadcast, logs } = require('./bot');

const PORT = Number(process.env.PORT || 8080);
const TOKEN = String(process.env.BACKEND_TOKEN || '');
const ORIGINS = String(process.env.ALLOWED_ORIGINS || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
const MAX_SLOTS = Math.max(1, Number(process.env.MAX_SLOTS || 1));

if (!TOKEN) {
  console.error('[AGNI BOT] FATAL: BACKEND_TOKEN is not set.');
  process.exit(1);
}
const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));

app.use(function (req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  next();
});

app.use(function (req, res, next) {
  const origin = req.headers.origin;
  if (origin && (ORIGINS.length === 0 || ORIGINS.indexOf(origin) !== -1)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const TOKEN_BUF = Buffer.from(TOKEN, 'utf8');

function requireToken(req, res, next) {
  const h = String(req.headers.authorization || '');
  const p = h.indexOf('Bearer ') === 0 ? h.slice(7).trim() : '';
  const b = Buffer.from(p, 'utf8');
  if (b.length !== TOKEN_BUF.length || b.length === 0 || !crypto.timingSafeEqual(b, TOKEN_BUF)) {
    return res.status(401).json({ ok: false, error: 'Unauthorized.' });
  }
  next();
}

const subs = new Set();

function broadcast(event, data) {
  const frame = 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
  subs.forEach(function (res) {
    try { res.write(frame); } catch (e) { subs.delete(res); }
  });
      }
setBroadcast(broadcast);

function statusPayload() {
  const s = botSnapshot();
  return {
    ok: true,
    online: s.online,
    status: s.status,
    error: s.error,
    uptimeSeconds: s.uptimeSeconds,
    position: s.position,
    players: s.players,
    server: s.server,
    auth: authSnapshot(),
    stats: {
      onlineBots: s.online ? 1 : 0,
      availableSlots: Math.max(0, MAX_SLOTS - (s.online ? 1 : 0)),
      selectedBots: s.status === 'idle' ? 0 : 1,
      maxSlots: MAX_SLOTS
      },
    bot: s,
    time: new Date().toISOString()
  };
}

app.get('/api/health', function (req, res) {
  res.json({ ok: true, service: 'agni-bot-backend', version: '2.0.0', uptime: Math.floor(process.uptime()) });
});

app.get('/api/logs', requireToken, function (req, res) {
  const limit = Math.min(400, Math.max(1, Number(req.query.limit) || 120));
  res.json({ ok: true, logs: logs.slice(-limit), status: bot.status });
});

app.get('/api/login-code', requireToken, async function (req, res) {
  try {
    if (auth.status === 'linked') {
      return res.status(409).json({
        ok: false,
        error: 'An Xbox account is already linked. Disconnect it first.',
        auth: authSnapshot()
      });
      }
    if (auth.deviceCode && auth.status === 'awaiting-user') {
      return res.json(Object.assign({ ok: true }, auth.deviceCode, { status: auth.status, auth: authSnapshot() }));
    }
    const snap = await beginDeviceCode();
    if (!snap.deviceCode) {
      return res.status(502).json({
        ok: false,
        error: 'Microsoft did not return a device code. Try again.',
        auth: snap
      });
    }
    return res.json(Object.assign({ ok: true }, snap.deviceCode, { status: snap.status, auth: snap }));
  } catch (err) {
    return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
  }
});
}
    return res.json(Object.assign({ ok: true }, snap.deviceCode, { status: snap.status, auth: snap }));
  } catch (err) {
    return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
  }
});

app.get('/api/auth/status', requireToken, function (req, res) {
  res.json({ ok: true, auth: authSnapshot() });
});
app.post('/api/auth/disconnect', requireToken, async function (req, res) {
  try {
    if (bot.client) await stopBot();
    const snap = await disconnectAuth();
    pushLog('info', 'Xbox account disconnected and cached tokens wiped.');
    res.json({ ok: true, auth: snap });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/start', requireToken, async function (req, res) {
  try {
    const snap = await startBot();
    res.json({ ok: true, bot: snap, status: statusPayload() });
  } catch (err) {
    res.status(err.statusCode || 500).json({ ok: false, error: err.message, bot: botSnapshot() });
  }
});

app.post('/api/stop', requireToken, async function (req, res) {
  try {
    const snap = await stopBot();
    res.json({ ok: true, bot: snap, status: statusPayload() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/events', requireToken, function (req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write('retry: 3000\n\n');
  subs.add(res);
  const hb = setInterval(function () {
    try { res.write(': ping\n\n'); } catch (e) {}
  }, 20000);
  req.on('close', function () {
    clearInterval(hb);
    subs.delete(res);
  });
});

app.use('/api', function (req, res) {
  res.status(404).json({ ok: false, error: 'Unknown endpoint.' });
});

if (restoreAuth()) {
  pushLog('success', 'Restored linked Xbox account: ' + (auth.gamertag || 'unknown') + '.');
} else {
  pushLog('info', 'No linked Xbox account. Sign in with Microsoft to begin.');
}

const server = app.listen(PORT, function () {
  console.log('[AGNI BOT] backend listening on :' + PORT);
});

function shutdown() {
  stopBot().catch(function () {}).then(function () {
    server.close(function () { process.exit(0); });
  });
  setTimeout(function () { process.exit(0); }, 5000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', function (err) {
  console.error('[AGNI BOT] unhandled rejection:', err);
});
