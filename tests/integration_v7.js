const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');

const testDbPath = path.join(__dirname, 'test_v7.db');
for (const ext of ['', '-wal', '-shm']) {
  if (fs.existsSync(testDbPath + ext)) fs.unlinkSync(testDbPath + ext);
}

process.env.MINTY_DB_PATH = testDbPath;
process.env.MINTY_BACKUPS_DIR = path.join(__dirname, 'test_v7_backups');
process.env.PORT = '18095';
process.env.HTTPS_PORT = '18495';
process.env.REMOTE_OWNER_PORT = '18096';

const { db, initDatabase } = require('../db');
initDatabase();
const { setOwnerCredential } = require('../src/auth');
setOwnerCredential('1234', 'PIN');

const { app, httpServer, httpsServer, remoteOwnerServer } = require('../server');

let ownerCookie = '';

function req(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const r = http.request({
      host: '127.0.0.1',
      port: 18095,
      path: urlPath,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(ownerCookie ? { Cookie: ownerCookie } : {}),
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {})
      }
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        if (res.headers['set-cookie']) {
          ownerCookie = res.headers['set-cookie'][0].split(';')[0];
        }
        try {
          resolve({ status: res.statusCode, data: JSON.parse(data) });
        } catch {
          resolve({ status: res.statusCode, data });
        }
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

(async () => {
  try {
    const login = await req('POST', '/api/auth/login', { secret: '1234' });
    assert.strictEqual(login.status, 200);

    // Seed 3 In Stock phones + Dealer Partner
    const imeiA = '359182040000112';
    const imeiB = '359182040000229';
    const imeiC = '359182040000336';
    const imeiD = '359182040000443';

    const stockRes = await req('POST', '/api/deals', {
      deal_type: 'Add Stock (Vendor)',
      phones_in: [
        { imei_1: imeiA, brand: 'Apple', model: 'iPhone 14', price_inr: 25000, expected_price_inr: 30000 },
        { imei_1: imeiB, brand: 'Apple', model: 'iPhone 13', price_inr: 16000, expected_price_inr: 20000 },
        { imei_1: imeiC, brand: 'Apple', model: 'iPhone 15', price_inr: 35000, expected_price_inr: 40000 },
        { imei_1: imeiD, brand: 'Apple', model: 'iPhone 15 Pro', price_inr: 42000, expected_price_inr: 50000 }
      ],
      idempotency_key: 'v7_seed_stock'
    });
    assert.strictEqual(stockRes.status, 201);

    const dealerRes = await req('POST', '/api/contacts', {
      name: 'V7 Dealer Partner',
      phone_number: '9988776655',
      roles: ['Dealer Partner']
    });
    assert.strictEqual(dealerRes.status, 201);
    const dealerId = dealerRes.data.contact.contact_id;

    // Test (f): Dealer takes 2 phones at 30,000 and 20,000, pays 0 -> owes 50,000
    const give1 = await req('POST', '/api/deals', {
      deal_type: 'Give to Dealer Partner',
      contact_id: dealerId,
      phones_out: [
        { imei_1: imeiA, price_inr: 30000 },
        { imei_1: imeiB, price_inr: 20000 }
      ],
      money_amount_inr: 0,
      idempotency_key: 'v7_give_1'
    });
    assert.strictEqual(give1.status, 201);
    let prof = await req('GET', `/api/contacts/${dealerId}`);
    assert.strictEqual(prof.data.dealer_summary.he_owes_paise, 5000000);
    assert.strictEqual(prof.data.dealer_summary.still_with_him_count, 2);
    assert.strictEqual(prof.data.dealer_summary.still_with_him_paise, 5000000);
    console.log('PASS (f): Dealer handover adds ₹50,000 immediately');

    // Test (g): Unsold return on ₹20,000 phone -> In Stock immediately, balance ₹30,000
    const ret1 = await req('POST', '/api/deals', {
      deal_type: 'Dealer Partner Returns',
      contact_id: dealerId,
      phones_in: [{ imei_1: imeiB, condition: 'Good' }],
      idempotency_key: 'v7_ret_1'
    });
    assert.strictEqual(ret1.status, 201);
    const devB = await req('GET', `/api/devices/${imeiB}`);
    assert.strictEqual(devB.data.device.current_status, 'In Stock');
    prof = await req('GET', `/api/contacts/${dealerId}`);
    assert.strictEqual(prof.data.dealer_summary.he_owes_paise, 3000000);
    console.log('PASS (g): Unsold return restores In Stock and reduces balance to ₹30,000');

    // Test (h): Mark other phone Sold -> balance stays ₹30,000, status Sold (via dealer), pays ₹10,000 -> ₹20,000
    const sold1 = await req('POST', '/api/deals', {
      deal_type: 'Dealer Partner Confirms Sale',
      contact_id: dealerId,
      phones_out: [{ imei_1: imeiA }],
      idempotency_key: 'v7_sold_1'
    });
    assert.strictEqual(sold1.status, 201);
    const devA = await req('GET', `/api/devices/${imeiA}`);
    assert.strictEqual(devA.data.device.current_status, 'Sold');
    prof = await req('GET', `/api/contacts/${dealerId}`);
    assert.strictEqual(prof.data.dealer_summary.he_owes_paise, 3000000);

    const pay1 = await req('POST', '/api/deals', {
      deal_type: 'Receive Payment',
      contact_id: dealerId,
      money_amount_inr: 10000,
      idempotency_key: 'v7_pay_1'
    });
    assert.strictEqual(pay1.status, 201);
    prof = await req('GET', `/api/contacts/${dealerId}`);
    assert.strictEqual(prof.data.dealer_summary.he_owes_paise, 2000000);
    console.log('PASS (h): Mark Sold preserves ₹30,000; ₹10,000 payment reduces to ₹20,000');

    // Test (i): Dealer2 takes ₹40,000 phone, pays ₹10,000, returns unsold -> I owe him ₹10,000 (credit)
    const d2Res = await req('POST', '/api/contacts', {
      name: 'V7 Dealer Credit',
      phone_number: '9988776644',
      roles: ['Dealer Partner']
    });
    const d2Id = d2Res.data.contact.contact_id;
    await req('POST', '/api/deals', {
      deal_type: 'Give to Dealer Partner',
      contact_id: d2Id,
      phones_out: [{ imei_1: imeiC, price_inr: 40000 }],
      money_amount_inr: 10000,
      idempotency_key: 'v7_give_2'
    });
    await req('POST', '/api/deals', {
      deal_type: 'Dealer Partner Returns',
      contact_id: d2Id,
      phones_in: [{ imei_1: imeiC, condition: 'Good' }],
      idempotency_key: 'v7_ret_2'
    });
    const d2Prof = await req('GET', `/api/contacts/${d2Id}`);
    assert.strictEqual(d2Prof.data.dealer_summary.he_owes_paise, 0);
    assert.strictEqual(d2Prof.data.dealer_summary.i_owe_credit_paise, 1000000);
    console.log('PASS (i): Return after partial payment shows ₹10,000 credit owed to dealer');

    // Test (j): Sell phone list 50,000 at 47,500 (2,500 / 5% discount) in Staff Mode -> Discounts report flags STAFF
    const saleDisc = await req('POST', '/api/deals', {
      deal_type: 'Customer Bill',
      contact_id: 'cnt_walkin',
      phones_out: [{ imei_1: imeiD, list_price_inr: 50000, price_inr: 47500, discount_reason: 'Bargain' }],
      given_in_mode: 'STAFF',
      money_amount_inr: 47500,
      idempotency_key: 'v7_disc_sale'
    });
    assert.strictEqual(saleDisc.status, 201);
    assert.strictEqual(saleDisc.data.totals.list_total_paise, 5000000);
    assert.strictEqual(saleDisc.data.totals.total_discount_paise, 250000);
    assert.strictEqual(saleDisc.data.totals.net_payable_paise, 4750000);

    const discRep = await req('GET', '/api/reports/discounts');
    assert.strictEqual(discRep.status, 200);
    const item = discRep.data.items.find(x => x.imei_1 === imeiD);
    assert(item, 'Discount item present in Discounts report');
    assert.strictEqual(item.discount_paise, 250000);
    assert.strictEqual(item.given_in_mode, 'STAFF');
    assert.strictEqual(item.discount_percent, 5);
    console.log('PASS (j): Staff Mode discount recorded cleanly and flagged in Owner Discounts report');

    // Test (k): Data Health Check passes
    const health = await req('GET', '/api/reports/health-check');
    assert.strictEqual(health.status, 200);
    assert.strictEqual(health.data.ok, true);
    assert.strictEqual(health.data.issues.length, 0);
    console.log('PASS (k): Data Health Check passed with 0 issues');

    console.log('\nALL V7 ACCEPTANCE TESTS PASSED!');
  } finally {
    try { httpServer.close(); } catch {}
    try { httpsServer.close(); } catch {}
    try { remoteOwnerServer.close(); } catch {}
    try { db.close(); } catch {}
    for (const ext of ['', '-wal', '-shm']) {
      if (fs.existsSync(testDbPath + ext)) fs.unlinkSync(testDbPath + ext);
    }
    if (fs.existsSync(process.env.MINTY_BACKUPS_DIR)) {
      fs.rmSync(process.env.MINTY_BACKUPS_DIR, { recursive: true, force: true });
    }
  }
})();
