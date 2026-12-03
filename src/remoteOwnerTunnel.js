const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { spawn } = require('child_process');
const {
  SESSION_COOKIE_NAME,
  SESSION_TTL_DAYS,
  isAuthConfigured,
  verifyOwnerCredential,
  checkRateLimit,
  recordLoginFailure,
  clearLoginFailures,
  createOwnerSession,
  destroyOwnerSession,
  requireAuth
} = require('./auth');
const { buildDealsAndPeopleRouter } = require('./routes/dealsAndPeople');
const { db } = require('../db');

const REMOTE_PORT = parseInt(
  process.env.REMOTE_OWNER_PORT || String(parseInt(process.env.PORT || '8080', 10) + 1),
  10
);

let tunnelProc = null;
let tunnelUrl = null;
let tunnelState = 'stopped'; // 'stopped' | 'starting' | 'running' | 'error'
let tunnelError = null;
let lastStartedAt = null;
let remoteHttpServer = null;

function findCloudflaredBinary() {
  const candidates = [
    path.join(__dirname, '..', 'engine', 'cloudflared.exe'),
    path.join(__dirname, '..', 'engine', 'cloudflared'),
    'D:\\Minty Mobiles\\engine\\cloudflared.exe',
    'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    'C:\\Program Files\\cloudflared\\cloudflared.exe'
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const name of ['cloudflared.exe', 'cloudflared']) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

function getClientIpFromTunnel(req) {
  const cfIp = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || '';
  const first = String(cfIp).split(',')[0].trim();
  return first || req.ip || req.socket?.remoteAddress || 'unknown';
}

function createRemoteOwnerApp() {
  const remoteApp = express();
  remoteApp.disable('x-powered-by');
  remoteApp.use(express.json({ limit: '1mb' }));

  // Strict Read-Only Guard: only GET/HEAD/OPTIONS plus auth login/logout are permitted
  remoteApp.use((req, res, next) => {
    const method = req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      return next();
    }
    if (method === 'POST' && (req.path === '/api/auth/login' || req.path === '/api/auth/logout')) {
      return next();
    }
    return res.status(403).json({ error: 'Owner Remote View is strictly read-only.' });
  });

  // Serve only safe static assets and mobile owner view (never scanner or desktop register)
  remoteApp.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'owner.html'));
  });
  remoteApp.get('/owner', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'owner.html'));
  });
  remoteApp.use('/css', express.static(path.join(__dirname, '..', 'public', 'css')));
  remoteApp.use('/images', express.static(path.join(__dirname, '..', 'public', 'images')));
  remoteApp.use('/js/imei-client.js', express.static(path.join(__dirname, '..', 'public', 'js', 'imei-client.js')));
  remoteApp.get('/favicon.ico', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'favicon.ico'));
  });

  // Auth endpoints (rate-limited by real visitor IP from Cloudflare header)
  remoteApp.get('/api/auth/status', (req, res) => {
    const prof = db.prepare('SELECT auth_mode, shop_name FROM shop_profile WHERE id = 1').get();
    const { getOwnerSessionFromReq } = require('./auth');
    const session = getOwnerSessionFromReq(req);
    res.json({
      configured: isAuthConfigured(),
      authenticated: Boolean(session),
      auth_mode: prof ? prof.auth_mode : 'PIN',
      shop_name: prof ? prof.shop_name : 'Minty Mobiles',
      read_only: true
    });
  });

  remoteApp.post('/api/auth/login', (req, res) => {
    const ip = getClientIpFromTunnel(req);
    const limit = checkRateLimit(ip);
    if (!limit.allowed) {
      return res.status(429).json({
        error: `Too many failed attempts. Try again in ${limit.retryAfterSec}s.`,
        retry_after_sec: limit.retryAfterSec
      });
    }
    const { secret } = req.body || {};
    if (!isAuthConfigured()) {
      return res.status(400).json({ error: 'Owner login must be set up on the shop PC first.' });
    }
    if (!verifyOwnerCredential(secret)) {
      recordLoginFailure(ip);
      return res.status(401).json({ error: 'Incorrect password or PIN.' });
    }
    clearLoginFailures(ip);
    const sess = createOwnerSession('Remote Owner Phone', ip);
    const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.cookie(SESSION_COOKIE_NAME, sess.rawToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: Boolean(isHttps),
      maxAge: SESSION_TTL_DAYS * 24 * 3600 * 1000
    });
    res.json({ success: true, authenticated: true });
  });

  remoteApp.post('/api/auth/logout', (req, res) => {
    destroyOwnerSession(req);
    res.clearCookie(SESSION_COOKIE_NAME);
    res.json({ success: true });
  });

  // Require authenticated owner session for all remaining API routes
  remoteApp.use('/api', requireAuth({ allowScanner: false }));
  remoteApp.use(buildDealsAndPeopleRouter());

  remoteApp.use((err, req, res, next) => {
    console.error('Remote owner view error:', err);
    res.status(500).json({ error: 'Internal server error.' });
  });

  return remoteApp;
}

function startRemoteOwnerServer() {
  if (remoteHttpServer) return remoteHttpServer;
  const app = createRemoteOwnerApp();
  remoteHttpServer = http.createServer(app);
  remoteHttpServer.on('error', (err) => {
    console.warn(`[REMOTE] Read-Only Owner Listener notice (${REMOTE_PORT}):`, err.message);
  });
  remoteHttpServer.listen(REMOTE_PORT, '127.0.0.1', () => {
    console.log(`[REMOTE] Read-Only Owner Listener: http://127.0.0.1:${REMOTE_PORT}`);
  });
  return remoteHttpServer;
}

function getTunnelStatus() {
  const bin = findCloudflaredBinary();
  return {
    installed: Boolean(bin),
    binaryPath: bin,
    state: tunnelState,
    running: tunnelState === 'running' || tunnelState === 'starting',
    url: tunnelUrl,
    error: tunnelError,
    lastStartedAt,
    remotePort: REMOTE_PORT
  };
}

function startRemoteTunnel() {
  return new Promise((resolve) => {
    if (tunnelProc && tunnelUrl) {
      return resolve(getTunnelStatus());
    }
    const bin = findCloudflaredBinary();
    if (!bin) {
      tunnelState = 'error';
      tunnelError = 'cloudflared.exe not found. Install it once to enable remote QR access.';
      return resolve(getTunnelStatus());
    }

    stopRemoteTunnel();
    tunnelState = 'starting';
    tunnelError = null;
    tunnelUrl = null;
    lastStartedAt = new Date().toISOString();

    const proc = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${REMOTE_PORT}`], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    tunnelProc = proc;

    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        resolve(getTunnelStatus());
      }
    };

    const handleChunk = (chunk) => {
      const text = String(chunk || '');
      const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (match && !tunnelUrl) {
        tunnelUrl = match[0];
        tunnelState = 'running';
        tunnelError = null;
        finish();
      }
    };

    proc.stdout.on('data', handleChunk);
    proc.stderr.on('data', handleChunk);

    proc.on('error', (err) => {
      tunnelState = 'error';
      tunnelError = err.message;
      tunnelProc = null;
      finish();
    });

    proc.on('exit', (code) => {
      if (tunnelProc === proc) {
        tunnelProc = null;
        if (tunnelState !== 'stopped') {
          tunnelState = tunnelUrl ? 'stopped' : 'error';
          if (!tunnelUrl && !tunnelError) {
            tunnelError = `Tunnel exited (code ${code}). Check shop internet connection.`;
          }
          tunnelUrl = null;
        }
      }
      finish();
    });

    setTimeout(() => {
      if (!tunnelUrl && tunnelState === 'starting') {
        tunnelError = 'Timed out waiting for tunnel URL. Check shop internet connection.';
        finish();
      }
    }, 12000);
  });
}

function stopRemoteTunnel() {
  tunnelState = 'stopped';
  tunnelUrl = null;
  tunnelError = null;
  if (tunnelProc) {
    try {
      tunnelProc.kill();
    } catch {}
    tunnelProc = null;
  }
  return getTunnelStatus();
}

module.exports = {
  REMOTE_PORT,
  startRemoteOwnerServer,
  getTunnelStatus,
  startRemoteTunnel,
  stopRemoteTunnel
};
