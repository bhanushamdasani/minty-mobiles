const assert = require('assert');
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { WebSocket } = require('ws');

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minty-v5-test-'));
process.env.MINTY_DB_PATH = path.join(testDir, 'v5test.db');
process.env.MINTY_BACKUPS_DIR = path.join(testDir, 'backups');
process.env.PORT = '18081';
process.env.HTTPS_PORT = '18444';

const { httpServer, httpsServer } = require('../server');
const { db, initDatabase } = require('../db');
const { luhnCheck, classifyScannedCode, extractImeisFromText } = require('../src/imei');
const { migrateLegacyCopy } = require('../src/migrateLegacy');

function makeImei(prefix14) {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    let d = prefix14.charCodeAt(i) - 48;
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return prefix14 + String((10 - (sum % 10)) % 10);
}

let ownerCookie = '';

function reqJson(method, urlPath, body = null, headers = {}, useHttps = false) {
  return new Promise((resolve, reject) => {
    const mod = useHttps ? https : http;
    const port = useHttps ? 18444 : 18081;
    const data = body ? JSON.stringify(body) : null;
    const r = mod.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      rejectUnauthorized: false,
      headers: {
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        ...(ownerCookie ? { Cookie: ownerCookie } : {}),
        ...headers
      }
    }, (res) => {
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
  await new Promise(r => setTimeout(r, 400));
  const results = [];
  async function test(name, fn) {
    try {
      await fn();
      results.push(name);
      console.log(`PASS: ${name}`);
    } catch (err) {
      console.error(`FAIL: ${name} -> ${err.message}`);
      throw err;
    }
  }

  const I_IP17 = makeImei('35449123456789');
  const I_IP11 = makeImei('35198402948774');
  const I_DUAL1 = makeImei('35918204918381');
  const I_DUAL2 = makeImei('35918204918382');
  const I_D1 = makeImei('86928401928401');
  const I_D2 = makeImei('86928401928402');
  const I_D3 = makeImei('86928401928403');
  const I_D4 = makeImei('86928401928404');
  const I_VRET = makeImei('86209481029553');
  const batch10 = Array.from({ length: 9 }, (_, i) => makeImei(`3588000000001${i}`));

  await test('1. Auth Setup, IMEI Luhn/EID/MEID/OCR, & Scanner Link + Passcode Gun Switch', async () => {
    assert.strictEqual(luhnCheck(I_IP17), true);
    assert.strictEqual(classifyScannedCode('89049032005008882600012345678901').kind, 'EID');
    assert.deepStrictEqual(extractImeisFromText(`IMEI1 ${I_DUAL1} IMEI2 ${I_DUAL2}`), [I_DUAL1, I_DUAL2]);

    const setup = await reqJson('POST', '/api/auth/setup', { secret: '123456', mode: 'PIN' });
    assert.strictEqual(setup.status, 200);

    const qr = await reqJson('POST', '/api/scanner/pairing-token', { name: 'Official Phone' });
    const paired = await reqJson('POST', '/api/scanner/pair', { pair_token: qr.data.pair_token, name: 'Official Phone' }, {}, true);
    assert.strictEqual(paired.status, 200);
    const scnToken = paired.data.device_token;

    // Reused pair token fails
    const reused = await reqJson('POST', '/api/scanner/pair', { pair_token: qr.data.pair_token }, {}, true);
    assert.strictEqual(reused.status, 400);

    // WebSocket < 500ms scan in NEW_DEAL session
    const scnWs = new WebSocket(`wss://127.0.0.1:18444/ws/scanner?token=${scnToken}`, { rejectUnauthorized: false });
    await new Promise(r => scnWs.once('open', r));

    const sess = await reqJson('POST', '/api/scanner/session', { workflow_type: 'NEW_DEAL', title: 'Add Stock', active_side: 'IN', metadata: { deal_type: 'Add Stock (Vendor)' } });
    const sessId = sess.data.session.id;

    const t0 = Date.now();
    const ack = await new Promise(resolve => {
      scnWs.on('message', m => {
        const parsed = JSON.parse(String(m));
        if (parsed.event === 'scan_ack') resolve(parsed.payload);
      });
      scnWs.send(JSON.stringify({ type: 'scan', payload: { scan_id: 'ws_v5_1', session_id: sessId, raw_value: I_DUAL1, imei_2_candidate: I_DUAL2 } }));
    });
    assert.strictEqual(ack.status, 'accepted');
    assert.ok(Date.now() - t0 < 500);

    // Close session -> orphan goes to pending_scans
    await reqJson('DELETE', '/api/scanner/session');
    const orphan = await reqJson('POST', '/api/scanner/scan', { scan_id: 'orp_1', session_id: sessId, raw_value: I_IP17 }, { Cookie: '', Authorization: `Bearer ${scnToken}` }, true);
    assert.strictEqual(orphan.data.status, 'queued_pending');

    // Passcode-gated Gun vs Phone switch
    const badSw = await reqJson('POST', '/api/scanner/source', { source: 'GUN', secret: '999999' });
    assert.strictEqual(badSw.status, 401);
    await reqJson('POST', '/api/scanner/source', { source: 'GUN', secret: '123456' });
    const blocked = await reqJson('POST', '/api/scanner/scan', { scan_id: 'blk_1', raw_value: I_IP17 }, { Cookie: '', Authorization: `Bearer ${scnToken}` }, true);
    assert.strictEqual(blocked.data.code, 'SOURCE_LOCKED_TO_GUN');
    await reqJson('POST', '/api/scanner/source', { source: 'PHONE', secret: '123456' });

    scnWs.close();
  });

  await test('2. Add Stock without Vendor & Incomplete Details -> Complete Later + Dual SIM', async () => {
    const draft = await reqJson('POST', '/api/deals', {
      deal_type: 'Add Stock (Vendor)',
      phones_in: [{ brand: null, model: null, imei_1: null }] // nothing mandatory!
    });
    assert.strictEqual(draft.status, 201);

    const incList = await reqJson('GET', '/api/devices/incomplete');
    assert.strictEqual(incList.data.devices.length, 1);
    const draftDevId = incList.data.devices[0].device_id;
    assert.strictEqual(incList.data.devices[0].original_vendor_id, null);

    // Complete details later with Dual SIM IMEIs
    const upd = await reqJson('PUT', `/api/devices/${draftDevId}`, {
      imei_1: I_DUAL1, imei_2: I_DUAL2, brand: 'Apple', model: 'iPhone 15 Pro', storage: '256GB'
    });
    assert.strictEqual(upd.status, 200);
    assert.strictEqual(upd.data.details_complete, 1);

    // Duplicate IMEI_2 rejected on Add Stock
    const dup = await reqJson('POST', '/api/deals', {
      deal_type: 'Add Stock (Vendor)',
      phones_in: [{ imei_1: I_DUAL2, brand: 'Apple', model: 'iPhone 15 Pro' }]
    });
    assert.strictEqual(dup.status, 400);
  });

  let vendorId = '';
  let customerId = '';
  let dealerId = '';
  let sharedId = '';

  await test('3. Vendor Purchase, Partial Pay, Return to Vendor & Customer Walk-in Guard', async () => {
    const vRes = await reqJson('POST', '/api/contacts', { name: 'Sharma Mobile Shop', phone_number: '9811111111', roles: ['Vendor', 'Dealer Partner'] });
    sharedId = vRes.data.contact.contact_id;
    vendorId = sharedId;
    dealerId = sharedId;

    // Purchase iPhone 17 (₹60,000) + 1 returnable phone (₹40,000), pay ₹30,000
    const pur = await reqJson('POST', '/api/deals', {
      deal_type: 'Add Stock (Vendor)',
      contact_id: vendorId,
      money_amount_inr: 30000,
      money_direction: 'OUT',
      payment_mode: 'UPI',
      phones_in: [
        { imei_1: I_IP17, brand: 'Apple', model: 'iPhone 17', price_inr: 60000 },
        { imei_1: I_VRET, brand: 'OnePlus', model: 'OnePlus 12', price_inr: 40000 }
      ]
    });
    assert.strictEqual(pur.status, 201);
    assert.strictEqual(pur.data.balances.amount_to_pay_paise, 7000000); // 100k - 30k

    // Return I_VRET to Vendor -> Amount to Pay drops by ₹40,000 -> ₹30,000
    const vRet = await reqJson('POST', '/api/deals', {
      deal_type: 'Return to Vendor',
      contact_id: vendorId,
      phones_out: [{ imei_1: I_VRET }]
    });
    assert.strictEqual(vRet.status, 201);
    assert.strictEqual(vRet.data.balances.amount_to_pay_paise, 3000000);

    // Walk-in Customer with pending balance MUST be blocked
    const walkinFail = await reqJson('POST', '/api/deals', {
      deal_type: 'Customer Bill',
      contact_id: 'cnt_walkin',
      money_amount_inr: 10000,
      phones_out: [{ imei_1: I_IP17, price_inr: 70000 }]
    });
    assert.strictEqual(walkinFail.status, 400);
  });

  await test('4. Customer Exchange (ONE Combined Bill), Negative-Net Exchange & Customer Return', async () => {
    const cRes = await reqJson('POST', '/api/contacts', { name: 'Rohan Mehta', phone_number: '9822222222', roles: ['Customer'] });
    customerId = cRes.data.contact.contact_id;

    // Required acceptance example: iPhone 11 IN (15,000) + iPhone 17 OUT (70,000), pays 55,000 -> Settled
    const ex = await reqJson('POST', '/api/deals', {
      deal_type: 'Exchange',
      contact_id: customerId,
      money_amount_inr: 55000,
      money_direction: 'IN',
      payment_mode: 'UPI',
      phones_out: [{ imei_1: I_IP17, price_inr: 70000 }],
      phones_in: [{ imei_1: I_IP11, brand: 'Apple', model: 'iPhone 11', condition: 'Good', price_inr: 15000 }]
    });
    assert.strictEqual(ex.status, 201);
    assert.strictEqual(ex.data.totals.out_total_paise, 7000000);
    assert.strictEqual(ex.data.totals.in_total_paise, 1500000);
    assert.strictEqual(ex.data.totals.net_paise, 5500000);
    assert.strictEqual(ex.data.totals.remaining_paise, 0);
    assert.strictEqual(ex.data.balances.amount_to_receive_paise, 0);

    const ip11 = await reqJson('GET', `/api/devices/${I_IP11}`);
    assert.strictEqual(ip11.data.device.current_status, 'In Stock');
    assert.strictEqual(ip11.data.device.source_type, 'customer');
    assert.strictEqual(ip11.data.device.purchase_cost_paise, 1500000);
    const permanentIp11Id = ip11.data.device.device_id;

    // Customer returns iPhone 17 -> iPhone 17 goes back to In Stock, customer gets ₹70k credit; then refund ₹70k
    const cRet = await reqJson('POST', '/api/deals', {
      deal_type: 'Customer Return',
      contact_id: customerId,
      phones_in: [{ imei_1: I_IP17, condition: 'Good' }],
      money_amount_inr: 70000
    });
    assert.strictEqual(cRet.status, 201);
    assert.strictEqual(cRet.data.balances.amount_to_receive_paise, 0);
    assert.strictEqual(cRet.data.balances.receive_credit_paise, 0);

    // Exchange where trade-in is worth MORE than sale (Out 15k iPhone 11, In 25k Dual1-relink? Let's use I_D1 new -> Net -10k -> Amount to Pay 10k)
    const exNeg = await reqJson('POST', '/api/deals', {
      deal_type: 'Exchange',
      contact_id: customerId,
      money_amount_inr: 0,
      money_direction: 'OUT',
      phones_out: [{ imei_1: I_IP11, price_inr: 15000 }],
      phones_in: [{ imei_1: I_D1, brand: 'Samsung', model: 'S24', price_inr: 25000 }]
    });
    assert.strictEqual(exNeg.status, 201);
    assert.strictEqual(exNeg.data.balances.amount_to_pay_paise, 1000000);

    // Re-buy I_IP11 from customer -> must relink SAME permanent device_id!
    const buyBack = await reqJson('POST', '/api/deals', {
      deal_type: 'Buy from Customer',
      contact_id: customerId,
      money_amount_inr: 12000,
      money_direction: 'OUT',
      phones_in: [{ imei_1: I_IP11, price_inr: 12000 }]
    });
    assert.strictEqual(buyBack.status, 201);
    const ip11After = await reqJson('GET', `/api/devices/${I_IP11}`);
    assert.strictEqual(ip11After.data.device.device_id, permanentIp11Id);
    assert.strictEqual(ip11After.data.device.current_status, 'In Stock');
  });

  await test('5. Dealer Partner Handover, Confirm Sale, Return Credit, 10-Phone Rollback, Cancel Deal & Shared Settle', async () => {
    // Stock 3 phones (I_D2, I_D3, I_D4)
    await reqJson('POST', '/api/deals', {
      deal_type: 'Add Stock (Vendor)',
      phones_in: [
        { imei_1: I_D2, brand: 'Samsung', model: 'S24', price_inr: 35000 },
        { imei_1: I_D3, brand: 'Apple', model: 'iPhone 14', price_inr: 36000 },
        { imei_1: I_D4, brand: 'Apple', model: 'iPhone 15', price_inr: 45000 }
      ]
    });

    // Give 3 phones to shared contact (Sharma Mobile Shop, already Vendor with Amount to Pay ₹30,000!)
    const hnd = await reqJson('POST', '/api/deals', {
      deal_type: 'Give to Dealer Partner',
      contact_id: dealerId,
      phones_out: [
        { imei_1: I_D2, price_inr: 40000 },
        { imei_1: I_D3, price_inr: 40000 },
        { imei_1: I_D4, price_inr: 50000 }
      ]
    });
    assert.strictEqual(hnd.status, 201);
    const d3Check = await reqJson('GET', `/api/devices/${I_D3}`);
    assert.strictEqual(d3Check.data.device.current_status, 'With Dealer Partner');
    // Separate balances: Receive 130,000 AND Pay 30,000 (not auto-offset!)
    assert.strictEqual(hnd.data.balances.amount_to_receive_paise, 13000000);
    assert.strictEqual(hnd.data.balances.amount_to_pay_paise, 3000000);

    // Cannot sell With Dealer Partner phone to customer
    const sellBlocked = await reqJson('POST', '/api/deals', {
      deal_type: 'Customer Bill',
      contact_id: customerId,
      phones_out: [{ imei_1: I_D2, price_inr: 42000 }]
    });
    assert.strictEqual(sellBlocked.status, 400);

    // Dealer Partner Confirms Sale on I_D2 -> status Sold, receivable stays 130,000 (no double charge!)
    const conf = await reqJson('POST', '/api/deals', {
      deal_type: 'Dealer Partner Confirms Sale',
      contact_id: dealerId,
      phones_out: [{ imei_1: I_D2 }]
    });
    assert.strictEqual(conf.status, 201);
    assert.strictEqual(conf.data.balances.amount_to_receive_paise, 13000000);

    // Dealer Partner pays 100,000 -> Receive = 30,000; then returns I_D4 (₹50,000) -> Receive Credit = ₹20,000 ("I owe them 20,000")!
    await reqJson('POST', '/api/deals', {
      deal_type: 'Receive Payment',
      contact_id: dealerId,
      money_amount_inr: 100000,
      payment_mode: 'Bank'
    });
    const dRet = await reqJson('POST', '/api/deals', {
      deal_type: 'Dealer Partner Returns',
      contact_id: dealerId,
      phones_in: [{ imei_1: I_D4, condition: 'Good' }]
    });
    assert.strictEqual(dRet.status, 201);
    assert.strictEqual(dRet.data.balances.amount_to_receive_paise, 0);
    assert.strictEqual(dRet.data.balances.receive_credit_paise, 2000000);

    // Refund ₹20,000 credit to dealer (explicitly against Amount to Receive since shared contact also has Vendor payable!) -> Receive settled to 0!
    const refPay = await reqJson('POST', '/api/deals', {
      deal_type: 'Make Payment',
      contact_id: dealerId,
      account_type: 'Amount to Receive',
      money_amount_inr: 20000,
      payment_mode: 'Cash'
    });
    assert.strictEqual(refPay.data.balances.receive_credit_paise, 0);
    assert.strictEqual(refPay.data.balances.amount_to_pay_paise, 3000000);

    // 10-phone handover rollback on 1 bad phone (9 valid + 1 invalid)
    await reqJson('POST', '/api/deals', {
      deal_type: 'Add Stock (Vendor)',
      phones_in: batch10.map(im => ({ imei_1: im, brand: 'Vivo', model: 'X100', price_inr: 30000 }))
    });
    const fail10 = await reqJson('POST', '/api/deals', {
      deal_type: 'Give to Dealer Partner',
      contact_id: dealerId,
      phones_out: [...batch10.map(im => ({ imei_1: im, price_inr: 35000 })), { imei_1: I_D2, price_inr: 40000 }] // I_D2 is Sold -> fails!
    });
    assert.strictEqual(fail10.status, 400);
    const checkFirst = await reqJson('GET', `/api/devices/${batch10[0]}`);
    assert.strictEqual(checkFirst.data.device.current_status, 'In Stock'); // rolled back!

    // Explicit Settle against each other test: give I_D4 again for 50k, now Receive 50k & Pay 30k -> settle 30k -> Receive 20k, Pay 0!
    const h2 = await reqJson('POST', '/api/deals', {
      deal_type: 'Give to Dealer Partner',
      contact_id: dealerId,
      phones_out: [{ imei_1: I_D4, price_inr: 50000 }]
    });
    const settle = await reqJson('POST', `/api/contacts/${dealerId}/settle-accounts`, { reason: 'Mutual offset' });
    assert.strictEqual(settle.data.balances.amount_to_receive_paise, 2000000);
    assert.strictEqual(settle.data.balances.amount_to_pay_paise, 0);

    // Cancel Deal test (create a quick Customer Bill on I_IP11, then cancel it -> I_IP11 back to In Stock!)
    const s1 = await reqJson('POST', '/api/deals', {
      deal_type: 'Customer Bill',
      contact_id: customerId,
      phones_out: [{ imei_1: I_IP11, price_inr: 16000 }]
    });
    const cancel = await reqJson('POST', `/api/deals/${s1.data.transaction.transaction_id}/cancel`, { reason: 'Wrong customer' });
    assert.strictEqual(cancel.status, 200);
    const ip11Restored = await reqJson('GET', `/api/devices/${I_IP11}`);
    assert.strictEqual(ip11Restored.data.device.current_status, 'In Stock');
  });

  await test('6. Search (<200ms), Data Health Check, Legacy Migration Copy Test & Backup/Restore', async () => {
    const sr = await reqJson('GET', `/api/search?q=${I_D4.slice(-4)}`);
    assert.strictEqual(sr.status, 200);
    assert.ok(sr.data.query_ms < 200);
    assert.ok(sr.data.devices.some(d => d.imei_1 === I_D4));

    const health = await reqJson('GET', '/api/reports/health-check');
    assert.strictEqual(health.data.ok, true, JSON.stringify(health.data.issues));

    // Legacy migration test on an isolated copy of pre_v3 backup!
    const preV3 = 'D:/Minty Mobiles/backups/minty_mobiles_pre_v3_2026-12-02T18-19-11-400Z.db';
    if (fs.existsSync(preV3)) {
      const migDbPath = path.join(testDir, 'mig_target.db');
      const migDb = new Database(migDbPath);
      migDb.pragma('journal_mode = WAL');
      migDb.pragma('foreign_keys = ON');
      // Borrow schema SQL by copying empty structure from test or running initDatabase-like DDL via child
      const schemaSql = db.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND type IN ('table','index','trigger') AND name NOT LIKE 'sqlite_%'").all().map(r => r.sql + ';').join('\n');
      migDb.exec(schemaSql);
      const migRes = migrateLegacyCopy(preV3, migDb);
      assert.strictEqual(migRes.summary.devices_migrated, 5);
      assert.strictEqual(migRes.health.ok, true, JSON.stringify(migRes.health.issues));
      migDb.close();
    }

    const bkp = await reqJson('POST', '/api/admin/backup-now', {});
    assert.strictEqual(bkp.status, 200);
    const rst = await reqJson('POST', '/api/admin/restore-backup', { filename: bkp.data.filename });
    assert.strictEqual(rst.status, 200);
  });

  await test('7. Customer Billing Direct Stock Selection (Model/IMEI), Vendor Name Shown Without Cost, Zero Vendor Mandate', async () => {
    // Stock a phone via Vendor Sharma Mobile Shop so original_vendor_name exists
    const I_CB1 = makeImei('35800000000901');
    await reqJson('POST', '/api/deals', {
      deal_type: 'Add Stock (Vendor)',
      contact_id: dealerId,
      phones_in: [{ imei_1: I_CB1, brand: 'Apple', model: 'iPhone 16 Pro', price_inr: 92000 }],
      money_amount_inr: 92000,
      money_direction: 'OUT'
    });

    // Search Customer Billing available stock by Model Name OR IMEI
    const byModel = await reqJson('GET', '/api/stock/available?q=iPhone%2016%20Pro');
    assert.strictEqual(byModel.status, 200);
    const matchModel = byModel.data.devices.find(d => d.imei_1 === I_CB1);
    assert.ok(matchModel, 'Should find In Stock phone by model name');
    assert.strictEqual(matchModel.original_vendor_name, 'Sharma Mobile Shop');
    assert.strictEqual(matchModel.purchase_cost_paise, undefined, 'Customer Billing must NOT expose Vendor purchase_cost_paise');

    const byImei = await reqJson('GET', `/api/stock/available?q=${I_CB1.slice(-6)}`);
    assert.strictEqual(byImei.status, 200);
    assert.ok(byImei.data.devices.some(d => d.imei_1 === I_CB1), 'Should find In Stock phone by last 6 IMEI digits');

    // Bill directly to Walk-in Customer without any Vendor field/mandate
    const cbBill = await reqJson('POST', '/api/deals', {
      deal_type: 'Customer Bill',
      contact_id: 'cnt_walkin',
      phones_out: [{ device_id: matchModel.device_id, imei_1: I_CB1, price_inr: 105000 }],
      money_amount_inr: 105000,
      money_direction: 'IN',
      payment_mode: 'UPI'
    });
    assert.strictEqual(cbBill.status, 201);

    // Sold phone disappears from /api/stock/available immediately
    const afterSale = await reqJson('GET', `/api/stock/available?q=${I_CB1}`);
    assert.strictEqual(afterSale.data.devices.length, 0);
  });

  console.log(`\nALL ${results.length} V5 SCENARIO SUITES PASSED!`);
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
