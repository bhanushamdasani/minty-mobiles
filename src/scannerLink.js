const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { db, genId } = require('../db');
const { sha256, isPrivateLanIp, normalizeIp, getScannerFromToken, getOwnerSessionFromReq } = require('./auth');
const { classifyScannedCode, lookupTac } = require('./imei');

// Connected clients
const desktopClients = new Set(); // WebSocket clients for desktop UI
const scannerClients = new Map(); // scannerId -> Set<WebSocket>
const sseDesktopClients = new Set(); // Express res objects
const sseScannerClients = new Map(); // scannerId -> Set<res>

// Recent scan_id idempotency cache (scan_id -> responsePayload)
const recentScanResults = new Map();
const MAX_SCAN_CACHE = 500;

function cacheScanResult(scanId, result) {
  if (!scanId) return;
  if (recentScanResults.size >= MAX_SCAN_CACHE) {
    const firstKey = recentScanResults.keys().next().value;
    recentScanResults.delete(firstKey);
  }
  recentScanResults.set(scanId, result);
}

function getActiveScannerSource() {
  const row = db.prepare('SELECT active_scanner_source FROM shop_profile WHERE id = 1').get();
  return (row && row.active_scanner_source) || 'PHONE';
}

function setActiveScannerSource(source) {
  const clean = String(source || '').toUpperCase();
  if (!['PHONE', 'GUN'].includes(clean)) {
    throw new Error('Scanner source must be PHONE or GUN.');
  }
  db.prepare("UPDATE shop_profile SET active_scanner_source = ?, updated_at = datetime('now') WHERE id = 1").run(clean);
  broadcastToDesktop('scanner_source_updated', { active_scanner_source: clean });
  broadcastToScanners('scanner_source_updated', { active_scanner_source: clean });
  return clean;
}

function getActiveSession() {
  return db.prepare(`
    SELECT s.*, c.name AS contact_name
    FROM scan_sessions s
    LEFT JOIN contacts c ON s.contact_id = c.contact_id
    WHERE s.status = 'ACTIVE'
    ORDER BY s.created_at DESC
    LIMIT 1
  `).get() || null;
}

function listConnectedScanners() {
  const rows = db.prepare(`
    SELECT id, name, platform, created_at, last_seen, revoked_at
    FROM paired_scanners
    WHERE revoked_at IS NULL
    ORDER BY created_at DESC
  `).all();

  return rows.map(r => {
    const wsSet = scannerClients.get(r.id);
    const sseSet = sseScannerClients.get(r.id);
    const online = (wsSet && wsSet.size > 0) || (sseSet && sseSet.size > 0);
    return { ...r, online: Boolean(online) };
  });
}

function sendJson(ws, obj) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(obj));
  }
}

function broadcastToDesktop(event, payload) {
  const msg = { event, payload, ts: Date.now() };
  for (const ws of desktopClients) {
    sendJson(ws, msg);
  }
  const sseData = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseDesktopClients) {
    try { res.write(sseData); } catch {}
  }
}

function broadcastToScanners(event, payload, targetScannerId = null) {
  const msg = { event, payload, ts: Date.now() };
  const sseData = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;

  for (const [sid, set] of scannerClients.entries()) {
    if (targetScannerId && sid !== targetScannerId) continue;
    for (const ws of set) sendJson(ws, msg);
  }
  for (const [sid, set] of sseScannerClients.entries()) {
    if (targetScannerId && sid !== targetScannerId) continue;
    for (const res of set) {
      try { res.write(sseData); } catch {}
    }
  }
}

function broadcastScannerRoster() {
  broadcastToDesktop('scanner_roster', {
    scanners: listConnectedScanners(),
    active_session: getActiveSession()
  });
}

// ==========================================
// PAIRING
// ==========================================
function createPairingToken(suggestedName = 'Office Phone') {
  const rawToken = crypto.randomBytes(16).toString('hex');
  const tokenHash = sha256(rawToken);
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString(); // 5 mins

  db.prepare(`
    INSERT INTO pairing_tokens (token_hash, suggested_name, expires_at)
    VALUES (?, ?, ?)
  `).run(tokenHash, String(suggestedName || 'Office Phone').trim(), expiresAt);

  return { pairToken: rawToken, expiresAt };
}

function redeemPairingToken(pairToken, name, platform = 'Mobile Browser') {
  if (!pairToken) throw new Error('Pairing token is required.');
  const tokenHash = sha256(String(pairToken).trim());

  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM pairing_tokens WHERE token_hash = ?').get(tokenHash);
    if (!row) throw new Error('Invalid pairing token.');
    if (row.used_at) throw new Error('This QR pairing token has already been used.');
    if (new Date(row.expires_at).getTime() < Date.now()) {
      throw new Error('Pairing QR code expired. Generate a fresh QR on the desktop.');
    }

    db.prepare("UPDATE pairing_tokens SET used_at = datetime('now') WHERE token_hash = ?").run(tokenHash);

    const scannerId = genId('scn');
    const rawDeviceToken = crypto.randomBytes(32).toString('hex');
    const deviceTokenHash = sha256(rawDeviceToken);
    const finalName = String(name || row.suggested_name || 'Office Phone').trim().slice(0, 40);

    db.prepare(`
      INSERT INTO paired_scanners (id, name, platform, token_hash, last_seen)
      VALUES (?, ?, ?, ?, datetime('now'))
    `).run(scannerId, finalName, String(platform || 'Mobile').slice(0, 40), deviceTokenHash);

    return {
      scanner_id: scannerId,
      name: finalName,
      device_token: rawDeviceToken
    };
  })();
}

function revokeScanner(scannerId) {
  const existing = db.prepare('SELECT * FROM paired_scanners WHERE id = ?').get(scannerId);
  if (!existing) throw new Error('Scanner not found.');

  db.prepare("UPDATE paired_scanners SET revoked_at = datetime('now') WHERE id = ?").run(scannerId);

  // Immediately disconnect active sockets for this scanner
  const wsSet = scannerClients.get(scannerId);
  if (wsSet) {
    for (const ws of wsSet) {
      sendJson(ws, { event: 'revoked', payload: { message: 'This scanner was revoked from Desktop Settings.' } });
      try { ws.close(4003, 'Scanner revoked'); } catch {}
    }
    scannerClients.delete(scannerId);
  }
  const sseSet = sseScannerClients.get(scannerId);
  if (sseSet) {
    for (const res of sseSet) {
      try { res.end(); } catch {}
    }
    sseScannerClients.delete(scannerId);
  }

  broadcastScannerRoster();
  return existing;
}

// ==========================================
// SCAN SESSIONS
// ==========================================
function startSession({ workflow_type, title, contact_id = null, active_side = 'IN', metadata = {}, allow_multi_scanner = false }) {
  const validTypes = ['NEW_DEAL', 'STOCK_TAKE'];
  if (!validTypes.includes(workflow_type)) {
    throw new Error('Invalid scan session workflow_type.');
  }
  const side = active_side === 'OUT' ? 'OUT' : 'IN';

  db.prepare("UPDATE scan_sessions SET status = 'CLOSED', closed_at = datetime('now') WHERE status = 'ACTIVE'").run();

  const id = genId('sess');
  db.prepare(`
    INSERT INTO scan_sessions (id, workflow_type, title, contact_id, active_side, metadata_json, status, allow_multi_scanner)
    VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?)
  `).run(
    id,
    workflow_type,
    String(title || workflow_type).trim(),
    contact_id || null,
    side,
    JSON.stringify(metadata || {}),
    allow_multi_scanner ? 1 : 0
  );

  const session = getActiveSession();
  broadcastToDesktop('session_updated', { session });
  broadcastToScanners('session_updated', { session });
  return session;
}

function updateSessionSide(active_side) {
  const active = getActiveSession();
  if (!active) return null;
  const side = active_side === 'OUT' ? 'OUT' : 'IN';
  db.prepare('UPDATE scan_sessions SET active_side = ? WHERE id = ?').run(side, active.id);
  const updated = getActiveSession();
  broadcastToDesktop('session_updated', { session: updated });
  broadcastToScanners('session_updated', { session: updated });
  return updated;
}

function closeSession(sessionId = null) {
  if (sessionId) {
    db.prepare("UPDATE scan_sessions SET status = 'CLOSED', closed_at = datetime('now') WHERE id = ? AND status = 'ACTIVE'").run(sessionId);
  } else {
    db.prepare("UPDATE scan_sessions SET status = 'CLOSED', closed_at = datetime('now') WHERE status = 'ACTIVE'").run();
  }
  const session = getActiveSession();
  broadcastToDesktop('session_updated', { session });
  broadcastToScanners('session_updated', { session });
  return { closed: true, active_session: session };
}

// ==========================================
// CORE SCAN EVENT PROCESSOR
// ==========================================
function findDeviceByAnyImei(imei) {
  return db.prepare(`
    SELECT d.*,
      v.name AS original_vendor_name,
      h.name AS current_holder_name
    FROM devices d
    LEFT JOIN contacts v ON d.original_vendor_id = v.contact_id
    LEFT JOIN contacts h ON d.current_holder_contact_id = h.contact_id
    WHERE (d.imei_1 = ? OR d.imei_2 = ?) AND d.deleted_at IS NULL
    LIMIT 1
  `).get(imei, imei) || null;
}

function processScanEvent({ scan_id, session_id = null, raw_value, imei_2_candidate = null, symbology = 'CODE_128', timestamp = null, scanner = null }) {
  const scanId = String(scan_id || genId('scn_ev'));

  // 1. If scan came from a paired wireless phone, verify active source is PHONE
  if (scanner && getActiveScannerSource() === 'GUN') {
    return {
      scan_id: scanId,
      status: 'error',
      code: 'SOURCE_LOCKED_TO_GUN',
      message: 'Desktop is set to Hardware Scanner Gun. Enter owner passcode on desktop to switch to Phone.'
    };
  }

  // 2. Idempotency check (memory cache + pending_scans table)
  if (recentScanResults.has(scanId)) {
    return { ...recentScanResults.get(scanId), idempotent_replay: true };
  }
  const existingPending = db.prepare('SELECT * FROM pending_scans WHERE scan_id = ?').get(scanId);
  if (existingPending) {
    return {
      scan_id: scanId,
      status: 'queued_pending',
      message: 'Already queued in Desktop Pending Scans inbox',
      idempotent_replay: true
    };
  }

  // 2. Validate primary scanned barcode
  const classified = classifyScannedCode(raw_value);
  if (!classified.valid) {
    const resObj = {
      scan_id: scanId,
      status: 'invalid',
      kind: classified.kind,
      raw_value,
      message: classified.reason || 'Invalid IMEI'
    };
    cacheScanResult(scanId, resObj);
    return resObj;
  }

  const imei1 = classified.imei;

  // Validate optional second IMEI captured in same frame
  let imei2 = null;
  if (imei_2_candidate) {
    const c2 = classifyScannedCode(imei_2_candidate);
    if (c2.valid && c2.imei !== imei1) {
      imei2 = c2.imei;
    }
  }

  const existing = findDeviceByAnyImei(imei1) || (imei2 ? findDeviceByAnyImei(imei2) : null);
  const tacHint = lookupTac(db, imei1);
  const activeSession = getActiveSession();

  // 3. Check if scan belonged to a specific session that closed while offline
  if (session_id && (!activeSession || activeSession.id !== session_id)) {
    const pendingId = genId('pend');
    db.prepare(`
      INSERT INTO pending_scans (id, scan_id, scanner_id, raw_value, imei2_value, symbology, original_session_id, reason, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')
    `).run(
      pendingId,
      scanId,
      scanner ? scanner.id : null,
      imei1,
      imei2,
      symbology,
      session_id,
      'Original desktop session closed before phone synced'
    );
    broadcastToDesktop('pending_scans_updated', {
      count: db.prepare("SELECT COUNT(*) as c FROM pending_scans WHERE status = 'PENDING'").get().c
    });
    const resObj = {
      scan_id: scanId,
      status: 'queued_pending',
      imei1,
      imei2,
      message: 'Desktop session closed — saved to Pending Scans Inbox'
    };
    cacheScanResult(scanId, resObj);
    return resObj;
  }

  // 4. IDLE mode (no active session) -> Instant Lookup on Desktop
  if (!activeSession) {
    const payload = {
      scan_id: scanId,
      mode: 'LOOKUP',
      imei1,
      imei2,
      found: Boolean(existing),
      device: existing,
      tac_hint: tacHint,
      scanner_name: scanner ? scanner.name : 'Scanner'
    };
    broadcastToDesktop('lookup_scan', payload);

    const resObj = {
      scan_id: scanId,
      status: existing ? 'accepted' : 'not_found',
      mode: 'LOOKUP',
      imei1,
      imei2,
      device: existing,
      tac_hint: tacHint,
      message: existing
        ? `${existing.brand || 'Phone'} ${existing.model || ''} · ${existing.current_status}${existing.current_holder_name ? ' (' + existing.current_holder_name + ')' : ''}`.trim()
        : `Not registered (${tacHint ? tacHint.brand + ' ' + tacHint.model_name : 'Unknown model'})`
    };
    cacheScanResult(scanId, resObj);
    return resObj;
  }

  // 5. Enforce single active scanner lock unless allow_multi_scanner = 1
  if (scanner && !activeSession.allow_multi_scanner) {
    if (activeSession.active_scanner_id && activeSession.active_scanner_id !== scanner.id) {
      const otherSockets = scannerClients.get(activeSession.active_scanner_id);
      if (otherSockets && otherSockets.size > 0) {
        return {
          scan_id: scanId,
          status: 'error',
          message: 'Session is locked to another active scanner. Enable Multi-Scanner on desktop to allow two.'
        };
      }
    }
    if (!activeSession.active_scanner_id) {
      db.prepare('UPDATE scan_sessions SET active_scanner_id = ? WHERE id = ?').run(scanner.id, activeSession.id);
    }
  }

  // 6. Workflow-aware validation for NEW_DEAL (Phones Out / Phones In) or STOCK_TAKE
  let result;
  if (activeSession.workflow_type === 'NEW_DEAL' || activeSession.workflow_type === 'CUSTOMER_BILLING') {
    const side = activeSession.active_side || 'IN';
    let meta = {};
    try { meta = JSON.parse(activeSession.metadata_json || '{}'); } catch {}
    const dealType = meta.deal_type || '';

    if (side === 'OUT') {
      if (!existing) {
        result = {
          scan_id: scanId,
          status: 'invalid',
          session_id: activeSession.id,
          workflow_type: activeSession.workflow_type,
          side: 'OUT',
          imei1,
          message: 'Phone not found in Stock'
        };
      } else if (dealType === 'Dealer Partner Confirms Sale' || dealType === 'Dealer Confirms Sale') {
        if (existing.current_status !== 'With Dealer Partner') {
          result = {
            scan_id: scanId,
            status: 'duplicate',
            session_id: activeSession.id,
            workflow_type: activeSession.workflow_type,
            side: 'OUT',
            imei1,
            device: existing,
            message: `Not With Dealer Partner (Status: ${existing.current_status})`
          };
        } else {
          result = {
            scan_id: scanId,
            status: 'accepted',
            session_id: activeSession.id,
            workflow_type: activeSession.workflow_type,
            side: 'OUT',
            imei1,
            device: existing,
            message: `Confirmed: ${existing.brand || 'Phone'} ${existing.model || ''}`.trim()
          };
        }
      } else if (dealType === 'Return to Vendor') {
        if (!['In Stock', 'Defective'].includes(existing.current_status)) {
          result = {
            scan_id: scanId,
            status: 'duplicate',
            session_id: activeSession.id,
            workflow_type: activeSession.workflow_type,
            side: 'OUT',
            imei1,
            device: existing,
            message: `Unavailable (${existing.current_status})`
          };
        } else {
          result = {
            scan_id: scanId,
            status: 'accepted',
            session_id: activeSession.id,
            workflow_type: activeSession.workflow_type,
            side: 'OUT',
            imei1,
            device: existing,
            message: `Added Out: ${existing.brand || 'Phone'} ${existing.model || ''}`.trim()
          };
        }
      } else if (existing.current_status !== 'In Stock') {
        const reason = existing.current_holder_name
          ? `${existing.current_status} (${existing.current_holder_name})`
          : existing.current_status;
        result = {
          scan_id: scanId,
          status: 'duplicate',
          session_id: activeSession.id,
          workflow_type: activeSession.workflow_type,
          side: 'OUT',
          imei1,
          device: existing,
          message: `Cannot sell/handover — ${reason}`
        };
      } else {
        result = {
          scan_id: scanId,
          status: 'accepted',
          session_id: activeSession.id,
          workflow_type: activeSession.workflow_type,
          side: 'OUT',
          imei1,
          device: existing,
          message: `Phone Out: ${existing.brand || 'Phone'} ${existing.model || ''}`.trim()
        };
      }
    } else {
      // side === 'IN'
      if (dealType === 'Dealer Partner Returns' || dealType === 'Dealer Returns' || dealType === 'Customer Return') {
        if (!existing) {
          result = {
            scan_id: scanId,
            status: 'invalid',
            session_id: activeSession.id,
            workflow_type: 'NEW_DEAL',
            side: 'IN',
            imei1,
            message: 'Phone not found in system'
          };
        } else {
          result = {
            scan_id: scanId,
            status: 'accepted',
            session_id: activeSession.id,
            workflow_type: 'NEW_DEAL',
            side: 'IN',
            imei1,
            device: existing,
            message: `Return In: ${existing.brand || 'Phone'} ${existing.model || ''} (${existing.current_status})`.trim()
          };
        }
      } else if (existing && !['Sold', 'Returned to Vendor'].includes(existing.current_status)) {
        const holder = existing.current_holder_name
          ? `${existing.current_status} (${existing.current_holder_name})`
          : existing.current_status;
        result = {
          scan_id: scanId,
          status: 'duplicate',
          session_id: activeSession.id,
          workflow_type: 'NEW_DEAL',
          side: 'IN',
          imei1,
          device: existing,
          message: `Already registered — ${holder}`
        };
      } else if (existing && dealType === 'Add Stock (Vendor)') {
        result = {
          scan_id: scanId,
          status: 'duplicate',
          session_id: activeSession.id,
          workflow_type: 'NEW_DEAL',
          side: 'IN',
          imei1,
          device: existing,
          message: `Already registered (${existing.current_status}) — use Customer Purchase/Exchange or Return`
        };
      } else {
        result = {
          scan_id: scanId,
          status: 'accepted',
          session_id: activeSession.id,
          workflow_type: 'NEW_DEAL',
          side: 'IN',
          imei1,
          imei2,
          device: existing,
          tac_hint: tacHint,
          message: existing
            ? `Re-linking ${existing.brand || 'Phone'} ${existing.model || ''}`.trim()
            : (tacHint ? `Phone In: ${tacHint.brand} ${tacHint.model_name}` : `Phone In: ${imei1}`)
        };
      }
    }
  } else if (activeSession.workflow_type === 'STOCK_TAKE') {
    result = {
      scan_id: scanId,
      status: 'accepted',
      session_id: activeSession.id,
      workflow_type: 'STOCK_TAKE',
      imei1,
      device: existing,
      matched_in_stock: Boolean(existing && existing.current_status === 'In Stock'),
      message: existing
        ? `${existing.brand || 'Phone'} ${existing.model || ''} (${existing.current_status})`.trim()
        : `Unexpected IMEI: ${imei1}`
    };
  }

  // Push accepted/duplicate scan to desktop session UI in real time
  broadcastToDesktop('scan_received', {
    ...result,
    symbology,
    timestamp: timestamp || new Date().toISOString(),
    scanner_id: scanner ? scanner.id : null,
    scanner_name: scanner ? scanner.name : 'Scanner'
  });

  cacheScanResult(scanId, result);
  return result;
}

// ==========================================
// WEBSOCKET SERVER ATTACHMENT
// ==========================================
function attachWebSocketServers(servers) {
  const wss = new WebSocketServer({ noServer: true });

  wss.on('connection', (ws, req, clientInfo) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    if (clientInfo.role === 'DESKTOP') {
      desktopClients.add(ws);
      sendJson(ws, {
        event: 'hello',
        payload: {
          scanners: listConnectedScanners(),
          active_scanner_source: getActiveScannerSource(),
          active_session: getActiveSession(),
          pending_scans_count: db.prepare("SELECT COUNT(*) as c FROM pending_scans WHERE status = 'PENDING'").get().c
        }
      });

      ws.on('close', () => {
        desktopClients.delete(ws);
      });
    } else if (clientInfo.role === 'SCANNER') {
      const sid = clientInfo.scanner.id;
      if (!scannerClients.has(sid)) scannerClients.set(sid, new Set());
      scannerClients.get(sid).add(ws);
      broadcastScannerRoster();

      sendJson(ws, {
        event: 'hello',
        payload: {
          scanner: { id: clientInfo.scanner.id, name: clientInfo.scanner.name },
          active_scanner_source: getActiveScannerSource(),
          active_session: getActiveSession()
        }
      });

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(String(raw));
          if (msg.type === 'ping') {
            sendJson(ws, { event: 'pong', payload: { ts: Date.now() } });
            return;
          }
          if (msg.type === 'scan') {
            db.prepare("UPDATE paired_scanners SET last_seen = datetime('now') WHERE id = ?").run(sid);
            const result = processScanEvent({
              ...msg.payload,
              scanner: clientInfo.scanner
            });
            sendJson(ws, { event: 'scan_ack', payload: result });
          }
        } catch (err) {
          sendJson(ws, { event: 'error', payload: { message: err.message } });
        }
      });

      ws.on('close', () => {
        const set = scannerClients.get(sid);
        if (set) {
          set.delete(ws);
          if (set.size === 0) scannerClients.delete(sid);
        }
        broadcastScannerRoster();
      });
    }
  });

  // Heartbeat keep-alive
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 20000);
  wss.on('close', () => clearInterval(heartbeat));

  for (const srv of servers) {
    srv.on('upgrade', (req, socket, head) => {
      try {
        const ip = normalizeIp(req.socket?.remoteAddress);
        if (!isPrivateLanIp(ip)) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }

        const url = new URL(req.url, 'https://localhost');
        if (url.pathname === '/ws/desktop') {
          const session = getOwnerSessionFromReq(req);
          if (!session) {
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
          }
          wss.handleUpgrade(req, socket, head, (ws) => {
            wss.emit('connection', ws, req, { role: 'DESKTOP', session });
          });
          return;
        }

        if (url.pathname === '/ws/scanner') {
          const token = url.searchParams.get('token') || req.headers['x-scanner-token'];
          const scanner = getScannerFromToken(token);
          if (!scanner) {
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
          }
          wss.handleUpgrade(req, socket, head, (ws) => {
            wss.emit('connection', ws, req, { role: 'SCANNER', scanner });
          });
          return;
        }

        socket.destroy();
      } catch {
        socket.destroy();
      }
    });
  }
}

function registerSseDesktop(res) {
  sseDesktopClients.add(res);
  res.on('close', () => sseDesktopClients.delete(res));
}

function registerSseScanner(scannerId, res) {
  if (!sseScannerClients.has(scannerId)) sseScannerClients.set(scannerId, new Set());
  sseScannerClients.get(scannerId).add(res);
  broadcastScannerRoster();
  res.on('close', () => {
    const set = sseScannerClients.get(scannerId);
    if (set) {
      set.delete(res);
      if (set.size === 0) sseScannerClients.delete(scannerId);
    }
    broadcastScannerRoster();
  });
}

module.exports = {
  getActiveScannerSource,
  setActiveScannerSource,
  getActiveSession,
  listConnectedScanners,
  createPairingToken,
  redeemPairingToken,
  revokeScanner,
  startSession,
  updateSessionSide,
  closeSession,
  processScanEvent,
  attachWebSocketServers,
  registerSseDesktop,
  registerSseScanner,
  broadcastToDesktop,
  broadcastScannerRoster
};
