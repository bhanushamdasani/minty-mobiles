const express = require('express');
const { db } = require('../../db');
const { requireAuth, getOwnerSessionFromReq, getScannerFromToken, extractBearerToken, verifyOwnerCredential } = require('../auth');
const { getPrimaryLanIp } = require('../certs');
const {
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
  registerSseDesktop,
  registerSseScanner,
  broadcastToDesktop
} = require('../scannerLink');

function buildScannerRouter({ httpPort, httpsPort }) {
  const router = express.Router();

  // Roster of paired scanners, active source & active session
  router.get('/api/scanner/roster', requireAuth({ allowScanner: false }), (req, res) => {
    res.json({
      scanners: listConnectedScanners(),
      active_scanner_source: getActiveScannerSource(),
      active_session: getActiveSession(),
      pending_scans_count: db.prepare("SELECT COUNT(*) as c FROM pending_scans WHERE status = 'PENDING'").get().c
    });
  });

  // Get/Switch active scanner source (PHONE vs GUN) protected by Owner Passcode
  router.get('/api/scanner/source', requireAuth({ allowScanner: true }), (req, res) => {
    res.json({ active_scanner_source: getActiveScannerSource() });
  });

  router.post('/api/scanner/source', requireAuth({ allowScanner: false }), (req, res) => {
    try {
      const { source, secret } = req.body || {};
      if (!secret || !verifyOwnerCredential(secret)) {
        return res.status(401).json({ error: 'Invalid owner passcode. Passcode is required to switch scanner source.' });
      }
      const updated = setActiveScannerSource(source);
      db.prepare(`
        INSERT INTO audit_log (id, actor, action, entity_type, entity_id, details_json)
        VALUES (?, 'owner', 'SWITCH_SCANNER_SOURCE', 'settings', '1', ?)
      `).run(`aud_${Date.now().toString(36)}`, JSON.stringify({ active_scanner_source: updated }));
      res.json({ success: true, active_scanner_source: updated });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Generate QR pairing payload
  router.post('/api/scanner/pairing-token', requireAuth({ allowScanner: false }), (req, res) => {
    const suggestedName = (req.body && req.body.name) || 'Office Phone';
    const { pairToken, expiresAt } = createPairingToken(suggestedName);
    const ip = getPrimaryLanIp();
    res.json({
      pair_token: pairToken,
      expires_at: expiresAt,
      cert_setup_url: `http://${ip}:${httpPort}/setup-cert`,
      pair_url: `https://${ip}:${httpsPort}/scanner?pair=${pairToken}`,
      https_port: httpsPort,
      http_port: httpPort,
      local_ip: ip
    });
  });

  // Phone redeems one-time QR pairing token
  router.post('/api/scanner/pair', (req, res) => {
    try {
      const { pair_token, name, platform } = req.body || {};
      const result = redeemPairingToken(pair_token, name, platform);
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Revoke paired scanner
  router.delete('/api/scanner/devices/:id', requireAuth({ allowScanner: false }), (req, res) => {
    try {
      revokeScanner(req.params.id);
      res.json({ success: true });
    } catch (err) {
      res.status(404).json({ error: err.message });
    }
  });

  // Current scan session (owner or paired scanner)
  router.get('/api/scanner/session', requireAuth({ allowScanner: true }), (req, res) => {
    res.json({ active_session: getActiveSession() });
  });

  // Start a workflow scan session on Desktop
  router.post('/api/scanner/session', requireAuth({ allowScanner: false }), (req, res) => {
    try {
      const { workflow_type, title, contact_id, active_side, metadata, allow_multi_scanner } = req.body || {};
      const session = startSession({ workflow_type, title, contact_id, active_side, metadata, allow_multi_scanner });
      res.json({ success: true, session });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Switch active side (Phones IN / Phones OUT) in open New Deal session
  router.patch('/api/scanner/session/side', requireAuth({ allowScanner: false }), (req, res) => {
    const active_side = req.body && req.body.active_side;
    const session = updateSessionSide(active_side);
    res.json({ success: true, session });
  });

  // Close active scan session
  router.delete('/api/scanner/session', requireAuth({ allowScanner: false }), (req, res) => {
    const sessionId = req.query.id || null;
    res.json(closeSession(sessionId));
  });

  // HTTP scan submission (also supports batch flush of offline queued scans!)
  router.post('/api/scanner/scan', requireAuth({ allowScanner: true }), (req, res) => {
    const scanner = req.auth.role === 'SCANNER' ? req.auth.scanner : null;
    const body = req.body || {};

    if (Array.isArray(body.scans)) {
      const results = body.scans.map(item => processScanEvent({ ...item, scanner }));
      return res.json({ success: true, results });
    }

    const result = processScanEvent({ ...body, scanner });
    res.json(result);
  });

  // SSE fallback channel for real-time updates (Desktop or Scanner)
  router.get('/api/scanner/events', (req, res) => {
    const ownerSess = getOwnerSessionFromReq(req);
    const scannerToken = req.query.token || extractBearerToken(req);
    const scanner = getScannerFromToken(scannerToken);

    if (!ownerSess && !scanner) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    if (ownerSess) {
      registerSseDesktop(res);
      res.write(`event: hello\ndata: ${JSON.stringify({
        scanners: listConnectedScanners(),
        active_session: getActiveSession()
      })}\n\n`);
    } else if (scanner) {
      registerSseScanner(scanner.id, res);
      res.write(`event: hello\ndata: ${JSON.stringify({
        scanner: { id: scanner.id, name: scanner.name },
        active_session: getActiveSession()
      })}\n\n`);
    }

    const keepAlive = setInterval(() => {
      try { res.write(': ping\n\n'); } catch {}
    }, 20000);
    res.on('close', () => clearInterval(keepAlive));
  });

  // Pending Scans Inbox (scans queued offline whose desktop session closed)
  router.get('/api/scanner/pending', requireAuth({ allowScanner: false }), (req, res) => {
    const rows = db.prepare(`
      SELECT ps.*, s.name AS scanner_name
      FROM pending_scans ps
      LEFT JOIN paired_scanners s ON ps.scanner_id = s.id
      WHERE ps.status = 'PENDING'
      ORDER BY ps.created_at DESC
    `).all();
    res.json({ pending: rows });
  });

  router.post('/api/scanner/pending/:id/resolve', requireAuth({ allowScanner: false }), (req, res) => {
    db.prepare("UPDATE pending_scans SET status = 'RESOLVED', resolved_at = datetime('now') WHERE id = ?").run(req.params.id);
    const count = db.prepare("SELECT COUNT(*) as c FROM pending_scans WHERE status = 'PENDING'").get().c;
    broadcastToDesktop('pending_scans_updated', { count });
    res.json({ success: true, count });
  });

  router.post('/api/scanner/pending/:id/dismiss', requireAuth({ allowScanner: false }), (req, res) => {
    db.prepare("UPDATE pending_scans SET status = 'DISMISSED', resolved_at = datetime('now') WHERE id = ?").run(req.params.id);
    const count = db.prepare("SELECT COUNT(*) as c FROM pending_scans WHERE status = 'PENDING'").get().c;
    broadcastToDesktop('pending_scans_updated', { count });
    res.json({ success: true, count });
  });

  return router;
}

module.exports = { buildScannerRouter };
