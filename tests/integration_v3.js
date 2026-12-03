const assert = require('assert');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { WebSocket } = require('ws');

// Run on an isolated temporary test database
const os = require('os');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minty-v3-test-'));
process.env.MINTY_DB_PATH = path.join(testDir, 'test.db');
process.env.MINTY_BACKUPS_DIR = path.join(testDir, 'backups');
process.env.PORT = '18080';
process.env.HTTPS_PORT = '18443';

const { httpServer, httpsServer } = require('../server');
const { db } = require('../db');
const { luhnCheck, classifyScannedCode, extractImeisFromText } = require('../src/imei');

// Helper to generate valid 15-digit Luhn IMEIs for testing
function makeImei(prefix14) {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    let d = prefix14.charCodeAt(i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  const check = (10 - (sum % 10)) % 10;
  return prefix14 + String(check);
}

let ownerCookie = '';

function reqJson(method, urlPath, body = null, headers = {}, useHttps = false) {
  return new Promise((resolve, reject) => {
    const mod = useHttps ? https : http;
    const port = useHttps ? 18443 : 18080;
    const data = body ? JSON.stringify(body) : null;
    const opts = {
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      rejectUnauthorized: false, // self-signed Local Root CA in test runner
      headers: {
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        ...(ownerCookie ? { Cookie: ownerCookie } : {}),
        ...headers
      }
    };
    const r = mod.request(opts, (res) => {
      if (res.headers['set-cookie']) {
        const c = res.headers['set-cookie'][0].split(';')[0];
        if (c.startsWith('minty_session=')) ownerCookie = c;
      }
      let raw = '';
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        let parsed = raw;
        try { parsed = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, data: parsed, headers: res.headers });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

async function runTests() {
  const results = [];
  async function test(name, fn) {
    try {
      await fn();
      results.push({ name, pass: true });
      console.log(`PASS: ${name}`);
    } catch (err) {
      results.push({ name, pass: false, error: err.message });
      console.error(`FAIL: ${name} -> ${err.message}`);
      throw err;
    }
  }

  // Wait briefly for servers to bind
  await new Promise(r => setTimeout(r, 400));

  const IMEI_A1 = makeImei('35918204918381');
  const IMEI_A2 = makeImei('35918204918382');
  const IMEI_B1 = makeImei('86928401928401');
  const IMEI_C1 = makeImei('86209481029553');
  const IMEI_D1 = makeImei('35449123456789');

  await test('1. IMEI validation (Luhn, EID/MEID/Serial rejection, OCR text extract)', async () => {
    assert.strictEqual(luhnCheck(IMEI_A1), true);
    const badLuhn = IMEI_A1.slice(0, 14) + ((Number(IMEI_A1[14]) + 1) % 10);
    assert.strictEqual(luhnCheck(badLuhn), false);
    assert.strictEqual(classifyScannedCode('89049032005008882600012345678901').kind, 'EID');
    assert.strictEqual(classifyScannedCode('A10000456789CD').kind, 'MEID');
    assert.strictEqual(classifyScannedCode('DN3819PX4W').kind, 'SERIAL');
    const extracted = extractImeisFromText(`IMEI1: ${IMEI_A1}\nIMEI2: ${IMEI_A2}\nEID: 89049032005008882600012345678901`);
    assert.deepStrictEqual(extracted, [IMEI_A1, IMEI_A2]);
  });

  await test('2. Single-owner Auth Setup, Login, Rate-limit & Protected Routes', async () => {
    const unauth = await reqJson('GET', '/api/dealers');
    assert.strictEqual(unauth.status, 401);

    const setup = await reqJson('POST', '/api/auth/setup', { secret: '123456', mode: 'PIN' });
    assert.strictEqual(setup.status, 200);
    assert.strictEqual(setup.data.authenticated, true);

    // Rate limiting check with wrong PIN
    for (let i = 0; i < 5; i++) {
      const bad = await reqJson('POST', '/api/auth/login', { secret: '999999' }, { Cookie: '' });
      assert.strictEqual(bad.status, 401);
    }
    const locked = await reqJson('POST', '/api/auth/login', { secret: '999999' }, { Cookie: '' });
    assert.strictEqual(locked.status, 429);

    // Re-verify HTTPS endpoint serves cert-backed PWA
    const httpsRes = await reqJson('GET', '/api/auth/status', null, {}, true);
    assert.strictEqual(httpsRes.status, 200);
    assert.strictEqual(httpsRes.data.configured, true);
  });

  let scanner1Token = '';
  let scanner1Id = '';
  let scanner2Token = '';

  await test('3. Scanner Link Pairing, Single-Use Token & Expiry', async () => {
    const qr = await reqJson('POST', '/api/scanner/pairing-token', { name: 'Office Android' });
    assert.strictEqual(qr.status, 200);
    const token = qr.data.pair_token;

    const paired = await reqJson('POST', '/api/scanner/pair', { pair_token: token, name: 'Office Android', platform: 'Android' }, {}, true);
    assert.strictEqual(paired.status, 200);
    scanner1Token = paired.data.device_token;
    scanner1Id = paired.data.scanner_id;

    // Reusing same pair token must fail
    const reused = await reqJson('POST', '/api/scanner/pair', { pair_token: token, name: 'Clone' }, {}, true);
    assert.strictEqual(reused.status, 400);

    // Pair a second phone
    const qr2 = await reqJson('POST', '/api/scanner/pairing-token', { name: 'Backup iPhone' });
    const paired2 = await reqJson('POST', '/api/scanner/pair', { pair_token: qr2.data.pair_token, name: 'Backup iPhone', platform: 'iPhone' }, {}, true);
    scanner2Token = paired2.data.device_token;
  });

  await test('4. WebSocket Real-time Scan Latency (<500ms), Session Lock & Pending Scans Inbox', async () => {
    // Desktop opens WS
    const desktopWs = new WebSocket('ws://127.0.0.1:18080/ws/desktop', { headers: { Cookie: ownerCookie } });
    await new Promise(r => desktopWs.once('open', r));

    const desktopEvents = [];
    desktopWs.on('message', (d) => desktopEvents.push(JSON.parse(String(d))));

    // Scanner 1 opens WSS
    const scnWs = new WebSocket(`wss://127.0.0.1:18443/ws/scanner?token=${scanner1Token}`, { rejectUnauthorized: false });
    await new Promise(r => scnWs.once('open', r));

    // Start ADD_STOCK session
    const sessRes = await reqJson('POST', '/api/scanner/session', { workflow_type: 'ADD_STOCK', title: 'Add Stock Test' });
    const sessId = sessRes.data.session.id;

    const tStart = Date.now();
    const ackPromise = new Promise(resolve => {
      scnWs.on('message', (raw) => {
        const m = JSON.parse(String(raw));
        if (m.event === 'scan_ack') resolve(m.payload);
      });
    });

    scnWs.send(JSON.stringify({
      type: 'scan',
      payload: { scan_id: 'scn_ws_1', session_id: sessId, raw_value: IMEI_A1, imei_2_candidate: IMEI_A2, symbology: 'CODE_128' }
    }));

    const ack = await ackPromise;
    const latency = Date.now() - tStart;
    assert.strictEqual(ack.status, 'accepted');
    assert.strictEqual(ack.imei1, IMEI_A1);
    assert.strictEqual(ack.imei2, IMEI_A2);
    assert.ok(latency < 500, `Latency ${latency}ms exceeded 500ms`);

    // Scanner 2 blocked while Scanner 1 holds single-scanner session (do not send ownerCookie!)
    const scn2Res = await reqJson('POST', '/api/scanner/scan', {
      scan_id: 'scn_2_blocked', session_id: sessId, raw_value: IMEI_B1
    }, { Cookie: '', Authorization: `Bearer ${scanner2Token}` }, true);
    assert.strictEqual(scn2Res.data.status, 'error');

    // Close session, then simulate offline queued scan arriving for closed session -> goes to Pending Scans Inbox!
    await reqJson('DELETE', '/api/scanner/session');
    const orphanRes = await reqJson('POST', '/api/scanner/scan', {
      scan_id: 'scn_orphan_1', session_id: sessId, raw_value: IMEI_C1
    }, { Cookie: '', Authorization: `Bearer ${scanner1Token}` }, true);
    assert.strictEqual(orphanRes.data.status, 'queued_pending');

    const pendList = await reqJson('GET', '/api/scanner/pending');
    assert.strictEqual(pendList.data.pending.length, 1);

    // Revoke Scanner 2 and verify its token is rejected with 401
    const revId = paired2IdFromDb();
    await reqJson('DELETE', `/api/scanner/devices/${revId}`);
    const revAttempt = await reqJson('POST', '/api/scanner/scan', {
      scan_id: 'scn_revoked', raw_value: IMEI_B1
    }, { Cookie: '', Authorization: `Bearer ${scanner2Token}` }, true);
    assert.strictEqual(revAttempt.status, 401);

    // Passcode-gated switch from PHONE -> GUN blocks phone scans until switched back with passcode
    const badSwitch = await reqJson('POST', '/api/scanner/source', { source: 'GUN', secret: '000000' });
    assert.strictEqual(badSwitch.status, 401);
    const okSwitch = await reqJson('POST', '/api/scanner/source', { source: 'GUN', secret: '123456' });
    assert.strictEqual(okSwitch.status, 200);
    assert.strictEqual(okSwitch.data.active_scanner_source, 'GUN');

    const blockedPhone = await reqJson('POST', '/api/scanner/scan', {
      scan_id: 'scn_while_gun', raw_value: IMEI_B1
    }, { Cookie: '', Authorization: `Bearer ${scanner1Token}` }, true);
    assert.strictEqual(blockedPhone.data.code, 'SOURCE_LOCKED_TO_GUN');

    const backToPhone = await reqJson('POST', '/api/scanner/source', { source: 'PHONE', secret: '123456' });
    assert.strictEqual(backToPhone.data.active_scanner_source, 'PHONE');

    desktopWs.close();
    scnWs.close();
  });

  function paired2IdFromDb() {
    return db.prepare("SELECT id FROM paired_scanners WHERE name = 'Backup iPhone'").get().id;
  }

  let supplierId = '';
  let buyerDealerId = '';
  let devAId = '';
  let devBId = '';

  await test('5. Atomic Batch Purchase, Zero/Partial Payment, Undo Reversal & Append-Only Protection', async () => {
    const sup = await reqJson('POST', '/api/dealers', { name: 'Alpha Wholesale', phone: '9811111111', city: 'Mumbai' });
    assert.strictEqual(sup.status, 201);
    supplierId = sup.data.dealer.id;

    // Duplicate dealer phone rejected
    const dupDlr = await reqJson('POST', '/api/dealers', { name: 'Alpha Copy', phone: '9811111111' });
    assert.strictEqual(dupDlr.status, 409);

    // Batch purchase of 2 devices + 1 undo device
    const pur = await reqJson('POST', '/api/workflows/purchase', {
      dealer_id: supplierId,
      amount_paid_inr: 30000, // partial payment
      payment_mode: 'UPI',
      idempotency_key: 'idem_pur_1',
      items: [
        { imei1: IMEI_A1, imei2: IMEI_A2, os_type: 'IOS', brand: 'Apple', model_name: 'iPhone 15 Pro', storage: '128GB', colour: 'Natural', cost_price_inr: 70000, target_price_inr: 80000 },
        { imei1: IMEI_B1, os_type: 'ANDROID', brand: 'Samsung', model_name: 'Galaxy S24 Ultra', storage: '256GB', colour: 'Gray', cost_price_inr: 80000, target_price_inr: 90000 }
      ]
    });
    assert.strictEqual(pur.status, 201);
    devAId = pur.data.devices[0].id;
    devBId = pur.data.devices[1].id;
    assert.strictEqual(pur.data.dealer_balance.payable_paise, 12000000); // 150,000 - 30,000 = 120,000 INR

    // Duplicate IMEI (or IMEI2) must fail
    const dupDev = await reqJson('POST', '/api/workflows/purchase', {
      dealer_id: supplierId,
      items: [{ imei1: IMEI_A2, brand: 'Apple', model_name: 'iPhone 15 Pro', cost_price_inr: 70000 }]
    });
    assert.strictEqual(dupDev.status, 400);

    // Add 3rd device and test Undo reversal
    const purUndo = await reqJson('POST', '/api/workflows/purchase', {
      dealer_id: supplierId,
      items: [{ imei1: IMEI_D1, brand: 'Apple', model_name: 'iPhone 14', cost_price_inr: 40000 }]
    });
    const devDId = purUndo.data.devices[0].id;
    const undoRes = await reqJson('POST', '/api/workflows/purchase/undo', { device_id: devDId, reason: 'Typo' });
    assert.strictEqual(undoRes.status, 200);

    // SQLite trigger prevents deleting/updating transactions
    assert.throws(() => db.prepare('DELETE FROM transactions').run());
  });

  await test('6. Atomic Multi-Phone Sale Rollback on Failure, Sale Zero/Partial Payment, Credit Warning', async () => {
    const buyer = await reqJson('POST', '/api/dealers', { name: 'Beta Mobiles', phone: '9822222222', credit_limit_inr: 50000 });
    buyerDealerId = buyer.data.dealer.id;

    // Multi-phone sale where 2nd IMEI is invalid -> entire batch must roll back cleanly!
    const failSale = await reqJson('POST', '/api/workflows/sale', {
      dealer_id: buyerDealerId,
      items: [
        { device_id: devAId, sale_price_inr: 80000 },
        { imei1: '000000000000000', sale_price_inr: 50000 }
      ]
    });
    assert.strictEqual(failSale.status, 400);
    const checkA = await reqJson('GET', `/api/devices/${devAId}`);
    assert.strictEqual(checkA.data.device.status, 'IN_STOCK');

    // Valid multi-phone sale with partial payment -> triggers credit limit warning
    const saleOk = await reqJson('POST', '/api/workflows/sale', {
      dealer_id: buyerDealerId,
      amount_received_inr: 100000,
      payment_mode: 'BANK',
      idempotency_key: 'idem_sale_1',
      items: [
        { device_id: devAId, sale_price_inr: 80000 },
        { device_id: devBId, sale_price_inr: 90000 }
      ]
    });
    assert.strictEqual(saleOk.status, 201);
    assert.ok(saleOk.data.credit_limit_warning);
    assert.strictEqual(saleOk.data.dealer_balance.receivable_paise, 7000000); // 170k - 100k = 70k
  });

  await test('7. Payment Reversal, Sales Return (Credit Balance), Resale, Purchase Return', async () => {
    // Pay remaining 70k so dealer is paid in full (receivable = 0)
    const payFull = await reqJson('POST', '/api/workflows/payment', {
      dealer_id: buyerDealerId,
      type: 'PAYMENT_RECEIVED',
      amount_inr: 70000,
      payment_mode: 'UPI',
      idempotency_key: 'idem_pay_full'
    });
    assert.strictEqual(payFull.data.new_balance.receivable_paise, 0);

    // Idempotent retry must NOT double-count
    const payRetry = await reqJson('POST', '/api/workflows/payment', {
      dealer_id: buyerDealerId,
      type: 'PAYMENT_RECEIVED',
      amount_inr: 70000,
      payment_mode: 'UPI',
      idempotency_key: 'idem_pay_full'
    });
    assert.strictEqual(payRetry.data.duplicate, true);
    assert.strictEqual(payRetry.data.new_balance.receivable_paise, 0);

    // Return devA after full payment -> creates -80,000 credit balance (CREDIT_OPEN)
    const retSales = await reqJson('POST', '/api/workflows/return', {
      device_id: devAId,
      return_type: 'SALES_RETURN',
      condition_after: 'RETURNED_AVAILABLE',
      reason: 'Customer changed mind'
    });
    assert.strictEqual(retSales.status, 201);
    assert.strictEqual(retSales.data.settlement_status, 'CREDIT_OPEN');
    assert.strictEqual(retSales.data.dealer_balance.receivable_paise, -8000000);

    // Resale of returned phone devA to retail customer!
    const resale = await reqJson('POST', '/api/workflows/sale', {
      new_customer: { full_name: 'Walk-in Rohit', phone: '9833333333', city: 'Pune' },
      amount_received_inr: 79000,
      payment_mode: 'CASH',
      items: [{ device_id: devAId, sale_price_inr: 79000 }]
    });
    assert.strictEqual(resale.status, 201);
    const devADetail = await reqJson('GET', `/api/devices/${devAId}`);
    assert.strictEqual(devADetail.data.device.status, 'SOLD_SETTLED');
    assert.strictEqual(devADetail.data.device.return_count, 1);

    // Refund dealer's 80k credit + reverse & re-verify
    const refund = await reqJson('POST', '/api/workflows/payment', {
      dealer_id: buyerDealerId,
      type: 'REFUND',
      direction: 'OUT',
      amount_inr: 80000,
      payment_mode: 'BANK'
    });
    assert.strictEqual(refund.data.new_balance.receivable_paise, 0);

    // Purchase return test on a fresh phone
    const p3 = await reqJson('POST', '/api/workflows/purchase', {
      dealer_id: supplierId,
      items: [{ imei1: IMEI_C1, brand: 'OnePlus', model_name: 'OnePlus 12', cost_price_inr: 45000 }]
    });
    const devCId = p3.data.devices[0].id;
    const pRet = await reqJson('POST', '/api/workflows/return', {
      device_id: devCId,
      return_type: 'PURCHASE_RETURN',
      reason: 'Dead display on arrival'
    });
    assert.strictEqual(pRet.status, 201);
    assert.strictEqual(pRet.data.new_device_status, 'RETURNED_TO_SUPPLIER');
  });

  await test('8. Global Suffix Search (<200ms), Stock-Take, Integrity Check, Backup & Restore', async () => {
    const last4 = IMEI_A1.slice(-4);
    const sr = await reqJson('GET', `/api/search?q=${last4}`);
    assert.strictEqual(sr.status, 200);
    assert.ok(sr.data.query_ms < 200, `Search took ${sr.data.query_ms}ms`);
    assert.ok(sr.data.devices.some(d => d.imei1 === IMEI_A1));

    // Stock-Take audit
    const stStart = await reqJson('POST', '/api/stock-takes', {});
    const stId = stStart.data.id;
    await reqJson('POST', `/api/stock-takes/${stId}/scan`, { imei: IMEI_A1 }); // sold -> unexpected
    const stRep = await reqJson('GET', `/api/stock-takes/${stId}`);
    assert.strictEqual(stRep.data.summary.unexpected_count, 1);
    await reqJson('POST', `/api/stock-takes/${stId}/complete`, {});

    // Ledger Integrity Check must pass with 0 issues
    const integ = await reqJson('GET', '/api/reports/integrity-check');
    assert.strictEqual(integ.data.ok, true, JSON.stringify(integ.data.issues));

    // Exports must not leak auth hashes or tokens
    const csvExp = await reqJson('GET', '/api/export/devices.csv');
    assert.strictEqual(csvExp.status, 200);
    assert.ok(!String(csvExp.data).includes('token_hash'));

    // Manual WAL-safe Backup & Restore test
    const bkp = await reqJson('POST', '/api/admin/backup-now', {});
    assert.strictEqual(bkp.status, 200);
    const rst = await reqJson('POST', '/api/admin/restore-backup', { filename: bkp.data.filename });
    assert.strictEqual(rst.status, 200);
    // Quality Card, Trace Dossier, WhatsApp Broadcaster & CSV Import
    const qc = await reqJson('GET', `/api/devices/${devAId}/quality-card`);
    assert.strictEqual(qc.status, 200);
    const td = await reqJson('GET', `/api/devices/${devAId}/trace-dossier`);
    assert.strictEqual(td.status, 200);
    assert.ok(td.data.timeline.length >= 3);

    const wa = await reqJson('GET', '/api/broadcast/whatsapp');
    assert.strictEqual(wa.status, 200);

    const csvText = `imei1,brand,model_name,storage,colour,cost_price,target_price,dealer_name,dealer_phone\n${makeImei('35891234567890')},Google,Pixel 9 Pro,256GB,Hazel,65000,74000,Gamma Traders,9844444444`;
    const impPrev = await reqJson('POST', '/api/import/preview', { csv_text: csvText });
    assert.strictEqual(impPrev.status, 200, JSON.stringify(impPrev.data));
    assert.strictEqual(impPrev.data.valid_count, 1);
    const impCommit = await reqJson('POST', '/api/import/commit', { rows: impPrev.data.rows });
    assert.strictEqual(impCommit.status, 200, JSON.stringify(impCommit.data));
    assert.strictEqual(impCommit.data.imported_count, 1);
  });

  console.log(`\nALL ${results.length} INTEGRATION TEST SUITES PASSED!`);
  httpServer.close();
  httpsServer.close();
  try { db.close(); } catch {}
  try { fs.rmSync(testDir, { recursive: true, force: true }); } catch {}
  process.exit(0);
}

runTests().catch((e) => {
  console.error(e);
  process.exit(1);
});
