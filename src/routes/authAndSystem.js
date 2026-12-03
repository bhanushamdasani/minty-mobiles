const express = require('express');
const fs = require('fs');
const path = require('path');
const { db, dbPath, backupsDir, createDatabaseBackup } = require('../../db');
const {
  SESSION_COOKIE_NAME,
  SESSION_TTL_DAYS,
  normalizeIp,
  isAuthConfigured,
  setOwnerCredential,
  verifyOwnerCredential,
  checkRateLimit,
  recordLoginFailure,
  clearLoginFailures,
  createOwnerSession,
  getOwnerSessionFromReq,
  destroyOwnerSession,
  requireAuth
} = require('../auth');
const { CA_CERT_PATH, getPrimaryLanIp, getLanAddresses } = require('../certs');
const { luhnCheck, normalizeDigits, lookupTac } = require('../imei');
const { getTunnelStatus, startRemoteTunnel, stopRemoteTunnel } = require('../remoteOwnerTunnel');

function buildAuthAndSystemRouter({ httpPort, httpsPort }) {
  const router = express.Router();

  // Certificate download & guided onboarding page (HTTP :8080 or HTTPS :8443)
  router.get('/certs/minty-local-ca.crt', (req, res) => {
    if (!fs.existsSync(CA_CERT_PATH)) {
      return res.status(404).send('CA certificate not initialized.');
    }
    res.setHeader('Content-Type', 'application/x-x509-ca-cert');
    res.setHeader('Content-Disposition', 'attachment; filename="minty-local-ca.crt"');
    res.sendFile(CA_CERT_PATH);
  });

  router.get('/setup-cert', (req, res) => {
    const primaryIp = getPrimaryLanIp();
    const httpsUrl = `https://${primaryIp}:${httpsPort}/scanner`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Minty Mobiles — Phone Scanner Certificate Setup</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; margin: 0; padding: 20px; background: #0f172a; color: #f8fafc; line-height: 1.5; }
    .card { max-width: 520px; margin: 0 auto; background: #1e293b; border: 1px solid #334155; border-radius: 16px; padding: 22px; }
    h1 { font-size: 1.25rem; margin: 0 0 8px; }
    p { color: #cbd5e1; font-size: 0.94rem; }
    .btn { display: block; text-align: center; background: #10b981; color: #022c22; font-weight: 700; text-decoration: none; padding: 14px 18px; border-radius: 12px; margin: 16px 0; font-size: 1rem; }
    .btn-sec { background: #334155; color: #f8fafc; }
    .step-box { background: #0f172a; border: 1px solid #334155; border-radius: 12px; padding: 14px; margin-top: 14px; }
    .step-box h2 { font-size: 0.98rem; margin: 0 0 8px; color: #34d399; }
    ol { margin: 0; padding-left: 20px; font-size: 0.9rem; color: #e2e8f0; }
    li { margin-bottom: 6px; }
    code { background: #334155; padding: 2px 6px; border-radius: 6px; font-size: 0.85rem; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Minty Mobiles · One-Time Scanner Trust Setup</h1>
    <p>Mobile browsers require HTTPS for live camera scanning. Install this local shop certificate once on your phone so it trusts your desktop over Wi-Fi.</p>
    <a class="btn" href="/certs/minty-local-ca.crt">1. Download Shop Certificate (.crt)</a>
    <div class="step-box">
      <h2>Android Instructions</h2>
      <ol>
        <li>Tap <strong>Download Shop Certificate</strong> above.</li>
        <li>Open <strong>Settings → Security &amp; Privacy → More Security → Encryption &amp; Credentials → Install a certificate → CA certificate</strong>.</li>
        <li>Tap <em>Install anyway</em> and select <code>minty-local-ca.crt</code> from Downloads.</li>
      </ol>
    </div>
    <div class="step-box">
      <h2>iPhone (iOS) Instructions</h2>
      <ol>
        <li>Open this page in <strong>Safari</strong> and tap <strong>Download Shop Certificate</strong>, then tap <strong>Allow</strong>.</li>
        <li>Open <strong>Settings → Profile Downloaded → Install</strong>.</li>
        <li>Go to <strong>Settings → General → About → Certificate Trust Settings</strong> and turn ON full trust for <strong>Minty Mobiles Local Root CA</strong>.</li>
      </ol>
    </div>
    <a class="btn btn-sec" href="${httpsUrl}">2. Open Secure Scanner (${httpsUrl})</a>
  </div>
</body>
</html>`);
  });

  // Auth status
  router.get('/api/auth/status', (req, res) => {
    const prof = db.prepare('SELECT auth_mode, shop_name FROM shop_profile WHERE id = 1').get();
    const session = getOwnerSessionFromReq(req);
    res.json({
      configured: isAuthConfigured(),
      authenticated: Boolean(session),
      auth_mode: prof ? prof.auth_mode : 'PIN',
      shop_name: prof ? prof.shop_name : 'Minty Mobiles'
    });
  });

  // First-run setup (only allowed when no password/PIN has been set yet)
  router.post('/api/auth/setup', (req, res) => {
    try {
      if (isAuthConfigured()) {
        return res.status(403).json({ error: 'Owner login is already configured. Sign in instead.' });
      }
      const { secret, mode = 'PIN' } = req.body || {};
      setOwnerCredential(secret, mode);
      const sess = createOwnerSession('Desktop Initial Setup', req.ip);
      res.cookie(SESSION_COOKIE_NAME, sess.rawToken, {
        httpOnly: true,
        sameSite: 'lax',
        secure: req.secure,
        maxAge: SESSION_TTL_DAYS * 24 * 3600 * 1000
      });
      res.json({ success: true, authenticated: true, auth_mode: mode });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Login (rate-limited)
  router.post('/api/auth/login', (req, res) => {
    const ip = normalizeIp(req.ip || req.socket?.remoteAddress);
    const limit = checkRateLimit(ip);
    if (!limit.allowed) {
      return res.status(429).json({
        error: `Too many failed attempts. Try again in ${limit.retryAfterSec}s.`,
        retry_after_sec: limit.retryAfterSec
      });
    }

    const { secret, label } = req.body || {};
    if (!isAuthConfigured()) {
      return res.status(400).json({ error: 'Owner login not configured yet.' });
    }
    if (!verifyOwnerCredential(secret)) {
      recordLoginFailure(ip);
      return res.status(401).json({ error: 'Incorrect password or PIN.' });
    }

    clearLoginFailures(ip);
    const sess = createOwnerSession(label || 'Owner Login', ip);
    res.cookie(SESSION_COOKIE_NAME, sess.rawToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: req.secure,
      maxAge: SESSION_TTL_DAYS * 24 * 3600 * 1000
    });
    res.json({ success: true, authenticated: true });
  });

  router.post('/api/auth/logout', (req, res) => {
    destroyOwnerSession(req);
    res.clearCookie(SESSION_COOKIE_NAME);
    res.json({ success: true });
  });

  router.post('/api/auth/change-secret', requireAuth({ allowScanner: false }), (req, res) => {
    try {
      const { current_secret, new_secret, mode = 'PIN' } = req.body || {};
      if (!verifyOwnerCredential(current_secret)) {
        return res.status(401).json({ error: 'Current password/PIN is incorrect.' });
      }
      setOwnerCredential(new_secret, mode);
      // Invalidate all other active sessions (including any remote owner phone sessions)
      const currentSess = getOwnerSessionFromReq(req);
      if (currentSess && currentSess.id) {
        db.prepare('DELETE FROM auth_sessions WHERE id != ?').run(currentSess.id);
      } else {
        db.prepare('DELETE FROM auth_sessions').run();
      }
      res.json({ success: true, auth_mode: mode === 'PIN' ? 'PIN' : 'PASSWORD' });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // System & Network info
  router.get('/api/system/network', requireAuth({ allowScanner: true }), (req, res) => {
    const primaryIp = getPrimaryLanIp();
    const allIps = getLanAddresses();
    const profile = db.prepare(`
      SELECT id, shop_name, tagline, phone, address, city, warranty_terms, bill_prefix,
             dead_stock_threshold_days, auth_mode, active_scanner_source, restrict_to_paired_scanners,
             backup_retention_days, last_auto_backup_date, discount_alert_percent, dealer_hold_alert_days
      FROM shop_profile WHERE id = 1
    `).get();
    res.json({
      localIp: primaryIp,
      allIps,
      httpPort,
      httpsPort,
      pcUrl: `http://127.0.0.1:${httpPort}`,
      mobileHttpsUrl: `https://${primaryIp}:${httpsPort}/scanner`,
      certSetupUrl: `http://${primaryIp}:${httpPort}/setup-cert`,
      mdnsUrl: `https://minty-mobiles.local:${httpsPort}/scanner`,
      shopProfile: profile
    });
  });

  // Settings
  router.get('/api/settings', requireAuth({ allowScanner: false }), (req, res) => {
    const profile = db.prepare(`
      SELECT id, shop_name, tagline, phone, address, city, warranty_terms, bill_prefix,
             dead_stock_threshold_days, auth_mode, active_scanner_source, restrict_to_paired_scanners,
             backup_retention_days, last_auto_backup_date, discount_alert_percent, dealer_hold_alert_days
      FROM shop_profile WHERE id = 1
    `).get();
    res.json({ success: true, profile });
  });

  router.put('/api/settings', requireAuth({ allowScanner: false }), (req, res) => {
    try {
      const b = req.body || {};
      db.prepare(`
        UPDATE shop_profile SET
          shop_name = COALESCE(?, shop_name),
          tagline = COALESCE(?, tagline),
          phone = COALESCE(?, phone),
          address = COALESCE(?, address),
          city = COALESCE(?, city),
          warranty_terms = COALESCE(?, warranty_terms),
          bill_prefix = COALESCE(?, bill_prefix),
          dead_stock_threshold_days = COALESCE(?, dead_stock_threshold_days),
          restrict_to_paired_scanners = COALESCE(?, restrict_to_paired_scanners),
          backup_retention_days = COALESCE(?, backup_retention_days),
          discount_alert_percent = COALESCE(?, discount_alert_percent),
          dealer_hold_alert_days = COALESCE(?, dealer_hold_alert_days),
          updated_at = datetime('now')
        WHERE id = 1
      `).run(
        b.shop_name !== undefined ? String(b.shop_name).trim() : null,
        b.tagline !== undefined ? String(b.tagline).trim() : null,
        b.phone !== undefined ? String(b.phone).trim() : null,
        b.address !== undefined ? String(b.address).trim() : null,
        b.city !== undefined ? String(b.city).trim() : null,
        b.warranty_terms !== undefined ? String(b.warranty_terms).trim() : null,
        b.bill_prefix !== undefined ? String(b.bill_prefix).trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) : null,
        b.dead_stock_threshold_days !== undefined ? parseInt(b.dead_stock_threshold_days, 10) : null,
        b.restrict_to_paired_scanners !== undefined ? (b.restrict_to_paired_scanners ? 1 : 0) : null,
        b.backup_retention_days !== undefined ? Math.max(3, parseInt(b.backup_retention_days, 10) || 14) : null,
        b.discount_alert_percent !== undefined ? Math.max(0, Math.min(100, parseInt(b.discount_alert_percent, 10) || 0)) : null,
        b.dealer_hold_alert_days !== undefined ? Math.max(1, parseInt(b.dealer_hold_alert_days, 10) || 15) : null
      );
      const updated = db.prepare(`
        SELECT id, shop_name, tagline, phone, address, city, warranty_terms, bill_prefix,
               dead_stock_threshold_days, auth_mode, active_scanner_source, restrict_to_paired_scanners,
               backup_retention_days, last_auto_backup_date, discount_alert_percent, dealer_hold_alert_days
        FROM shop_profile WHERE id = 1
      `).get();
      res.json({ success: true, profile: updated });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Backups & Restore (WAL-safe)
  router.get('/api/admin/backups', requireAuth({ allowScanner: false }), (req, res) => {
    try {
      const files = fs.readdirSync(backupsDir)
        .filter(f => f.endsWith('.db'))
        .map(f => {
          const st = fs.statSync(path.join(backupsDir, f));
          return { filename: f, size_bytes: st.size, modified_at: st.mtime.toISOString() };
        })
        .sort((a, b) => new Date(b.modified_at) - new Date(a.modified_at));
      res.json({ backups: files });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/api/admin/backup-now', requireAuth({ allowScanner: false }), async (req, res) => {
    try {
      const bkp = await createDatabaseBackup('manual');
      res.json({ success: true, ...bkp });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/api/admin/backup-download/:filename', requireAuth({ allowScanner: false }), (req, res) => {
    const safeName = path.basename(req.params.filename);
    const full = path.join(backupsDir, safeName);
    if (!safeName.endsWith('.db') || !fs.existsSync(full)) {
      return res.status(404).json({ error: 'Backup file not found.' });
    }
    res.download(full, safeName);
  });

  router.post('/api/admin/restore-backup', requireAuth({ allowScanner: false }), async (req, res) => {
    try {
      const { filename } = req.body || {};
      const safeName = path.basename(String(filename || ''));
      const sourcePath = path.join(backupsDir, safeName);
      if (!safeName.endsWith('.db') || !fs.existsSync(sourcePath)) {
        return res.status(404).json({ error: 'Backup file not found.' });
      }
      // Always take a pre-restore safety snapshot first
      await createDatabaseBackup('pre_restore');
      // Verify backup integrity before restoring
      const Database = require('better-sqlite3');
      const testDb = new Database(sourcePath, { readonly: true });
      const check = testDb.pragma('integrity_check');
      testDb.close();
      if (!check || check[0]?.integrity_check !== 'ok') {
        return res.status(400).json({ error: 'Selected backup failed SQLite integrity_check.' });
      }
      db.pragma('wal_checkpoint(TRUNCATE)');
      fs.copyFileSync(sourcePath, dbPath);
      res.json({ success: true, message: 'Backup restored. Restarting/reloading recommended.' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/api/admin/clear-data', requireAuth({ allowScanner: false }), async (req, res) => {
    try {
      const secret = (req.body && req.body.secret) || '';
      if (!verifyOwnerCredential(secret)) {
        return res.status(401).json({ error: 'Incorrect Owner PIN or password.' });
      }
      const bkp = await createDatabaseBackup('pre_reset');

      db.transaction(() => {
        db.exec(`
          DROP TRIGGER IF EXISTS trg_ledger_no_delete;
          DROP TRIGGER IF EXISTS trg_history_no_delete;
          DELETE FROM ledger_entries;
          DELETE FROM payments;
          DELETE FROM transaction_items;
          DELETE FROM stock_take_items;
          DELETE FROM stock_takes;
          DELETE FROM whatsapp_share_log;
          DELETE FROM device_history;
          DELETE FROM pending_scans;
          DELETE FROM scan_sessions;
          UPDATE transactions SET linked_transaction_id = NULL;
          DELETE FROM transactions;
          DELETE FROM devices;
          DELETE FROM contact_roles WHERE contact_id != 'cnt_walkin';
          DELETE FROM contacts WHERE is_system = 0;
          DELETE FROM audit_log;

          CREATE TRIGGER IF NOT EXISTS trg_ledger_no_delete
          BEFORE DELETE ON ledger_entries
          BEGIN
            SELECT RAISE(ABORT, 'Ledger history cannot be deleted; post a Reversal or Adjustment entry.');
          END;

          CREATE TRIGGER IF NOT EXISTS trg_history_no_delete
          BEFORE DELETE ON device_history
          BEGIN
            SELECT RAISE(ABORT, 'Device history cannot be deleted.');
          END;
        `);
        db.prepare("INSERT INTO audit_log (id, actor, action, entity_type, entity_id, details_json) VALUES (?, 'owner', 'CLEAR_MOCK_DATA', 'system', 'db', ?)")
          .run(`aud_${Date.now().toString(36)}`, JSON.stringify({ pre_reset_backup: bkp.filename }));
      })();

      res.json({ success: true, backup_filename: bkp.filename });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Catalog & IMEI validation + TAC hint
  router.get('/api/catalog', requireAuth({ allowScanner: true }), (req, res) => {
    const models = db.prepare('SELECT * FROM catalog_models WHERE is_active = 1 ORDER BY brand, model_name').all();
    res.json(models);
  });

  router.get('/api/imei/validate', requireAuth({ allowScanner: true }), (req, res) => {
    const imei = normalizeDigits(req.query.imei || '');
    const valid = luhnCheck(imei);
    if (!valid) {
      return res.json({ valid: false, imei, reason: imei.length !== 15 ? 'IMEI must be exactly 15 digits' : 'Invalid Luhn checksum' });
    }
    const existing = db.prepare(`
      SELECT d.device_id, d.internal_code, d.imei_1, d.imei_2, d.brand, d.model, d.storage, d.colour, d.current_status,
             c.name AS current_holder_name
      FROM devices d
      LEFT JOIN contacts c ON d.current_holder_contact_id = c.contact_id
      WHERE (d.imei_1 = ? OR d.imei_2 = ?) AND d.deleted_at IS NULL
      LIMIT 1
    `).get(imei, imei);
    const tac = lookupTac(db, imei);
    res.json({
      valid: true,
      imei,
      duplicate: Boolean(existing),
      existing_device: existing || null,
      tac_hint: tac
    });
  });

  // Remote Owner View (Read-Only Cloudflare Quick Tunnel + QR, locked behind Owner PIN/Password)
  function verifyPinForRemoteAction(req, res) {
    const ip = normalizeIp(req.ip || req.socket?.remoteAddress);
    const limit = checkRateLimit(ip);
    if (!limit.allowed) {
      res.status(429).json({ error: `Too many failed attempts. Try again in ${limit.retryAfterSec}s.` });
      return false;
    }
    const secret = (req.body && req.body.secret) || '';
    if (!verifyOwnerCredential(secret)) {
      recordLoginFailure(ip);
      res.status(401).json({ error: 'Incorrect Owner PIN or password.' });
      return false;
    }
    clearLoginFailures(ip);
    return true;
  }

  router.get('/api/remote-owner/status', requireAuth({ allowScanner: false }), (req, res) => {
    const st = getTunnelStatus();
    // Never expose the live tunnel URL without Owner PIN verification
    res.json({
      installed: st.installed,
      state: st.state,
      running: st.running,
      hasUrl: Boolean(st.url),
      error: st.error
    });
  });

  router.post('/api/remote-owner/unlock', requireAuth({ allowScanner: false }), (req, res) => {
    if (!verifyPinForRemoteAction(req, res)) return;
    res.json(getTunnelStatus());
  });

  router.post('/api/remote-owner/start', requireAuth({ allowScanner: false }), async (req, res) => {
    if (!verifyPinForRemoteAction(req, res)) return;
    const status = await startRemoteTunnel();
    res.json(status);
  });

  router.post('/api/remote-owner/stop', requireAuth({ allowScanner: false }), (req, res) => {
    if (!verifyPinForRemoteAction(req, res)) return;
    res.json(stopRemoteTunnel());
  });

  return router;
}

module.exports = { buildAuthAndSystemRouter };
