const Database = require('better-sqlite3');
const { genId } = require('../db');
const { reverseStr, normalizeDigits } = require('./imei');
const { paiseFromInr, appendLedgerEntry, runDataHealthCheck } = require('./ledger');

function cleanPhone(p) {
  return String(p || '').replace(/[^\d+]/g, '').trim();
}

/**
 * Migrates a legacy pre-v3 SQLite database file into an initialized v5 target database.
 * Maps suppliers -> Vendor, dealers -> Dealer Partner, customers -> Customer (merging same phone).
 */
function migrateLegacyCopy(legacyDbPath, targetDb) {
  const src = new Database(legacyDbPath, { readonly: true });

  const suppliers = src.prepare('SELECT * FROM suppliers').all();
  const dealers = src.prepare('SELECT * FROM dealers').all();
  const customers = src.prepare('SELECT * FROM customers').all();
  const phones = src.prepare('SELECT * FROM phones').all();
  const sales = src.prepare('SELECT * FROM sales').all();
  const memos = src.prepare('SELECT * FROM dealer_memos').all();
  const memoItems = src.prepare('SELECT * FROM dealer_memo_items').all();
  const dealerPayments = src.prepare('SELECT * FROM dealer_payments').all();

  const summary = {
    contacts_created: 0,
    contacts_merged: 0,
    devices_migrated: 0,
    transactions_migrated: 0,
    payments_migrated: 0
  };

  targetDb.transaction(() => {
    const phoneToContactId = new Map();
    const legacyIdToContactId = new Map();

    const upsertContact = (legacyId, { name, phone, altPhone = '', city = '', address = '', notes = '', role }) => {
      const normPhone = cleanPhone(phone);
      let contactId = normPhone && normPhone !== 'N/A' ? phoneToContactId.get(normPhone) : null;
      if (contactId) {
        summary.contacts_merged++;
      } else {
        contactId = genId('cnt');
        targetDb.prepare(`
          INSERT INTO contacts (contact_id, name, phone_number, alternate_phone, city, address, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(contactId, name || 'Unnamed', normPhone === 'N/A' ? '' : normPhone, cleanPhone(altPhone), city || '', address || '', notes || '');
        if (normPhone && normPhone !== 'N/A') phoneToContactId.set(normPhone, contactId);
        summary.contacts_created++;
      }
      if (role) {
        targetDb.prepare('INSERT OR IGNORE INTO contact_roles (contact_id, role) VALUES (?, ?)').run(contactId, role);
      }
      if (legacyId) legacyIdToContactId.set(legacyId, contactId);
      return contactId;
    };

    for (const s of suppliers) {
      upsertContact(s.id, { name: s.name, phone: s.phone, altPhone: s.alt_phone, city: s.city || s.state, role: 'Vendor' });
    }
    for (const d of dealers) {
      upsertContact(d.id, { name: d.name, phone: d.phone, altPhone: d.alt_phone, city: d.city, address: d.market_location, notes: d.notes, role: 'Dealer Partner' });
    }
    for (const c of customers) {
      if (String(c.id).startsWith('cust_dealer_')) {
        const dId = c.id.replace('cust_dealer_', '');
        if (legacyIdToContactId.has(dId)) {
          legacyIdToContactId.set(c.id, legacyIdToContactId.get(dId));
          continue;
        }
      }
      upsertContact(c.id, { name: c.full_name, phone: c.phone, altPhone: c.alt_phone, city: c.city, address: c.address, role: 'Customer' });
    }

    const legacyPhoneToNewDev = new Map();
    const statusMap = {
      IN_STOCK: 'In Stock',
      RESERVED: 'With Dealer Partner',
      SOLD: 'Sold',
      RETURNED: 'In Stock',
      IN_REPAIR: 'Defective'
    };

    let seq = 1;
    let txSeq = 1;
    for (const p of phones) {
      const devId = genId('dev');
      const internalCode = `MM-MIG-${String(seq++).padStart(4, '0')}`;
      const imei1 = normalizeDigits(p.imei_1) || null;
      const imei2 = normalizeDigits(p.imei_2) || null;
      const vendorId = p.supplier_id ? legacyIdToContactId.get(p.supplier_id) || null : null;
      const newStatus = statusMap[p.status] || 'In Stock';

      let holderId = null;
      if (newStatus === 'With Dealer Partner' && p.dealer_id) {
        holderId = legacyIdToContactId.get(p.dealer_id) || null;
      } else if (newStatus === 'Sold' && p.sale_id) {
        const sRow = sales.find(s => s.id === p.sale_id);
        if (sRow) holderId = legacyIdToContactId.get(sRow.customer_id) || null;
      }

      const costPaise = paiseFromInr(p.purchase_cost || 0);
      const targetPaise = paiseFromInr(p.target_selling_price || 0);

      targetDb.prepare(`
        INSERT INTO devices (
          device_id, internal_code, imei_1, imei_2, imei_1_rev, imei_2_rev, imei_last6,
          serial_number, os_type, brand, model, storage, colour, grade, battery_health,
          notes, purchase_cost_paise, expected_price_paise, source_type, original_vendor_id,
          purchase_date, current_status, current_holder_contact_id, details_complete, shop_location
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        devId, internalCode, imei1, imei2,
        imei1 ? reverseStr(imei1) : null,
        imei2 ? reverseStr(imei2) : null,
        imei1 ? imei1.slice(-6) : null,
        p.serial_number || null,
        p.os_type || 'ANDROID',
        p.brand || null,
        p.model_name || null,
        p.storage_capacity || null,
        p.variant_color || null,
        p.condition_grade || null,
        p.ios_battery_health || null,
        p.inspection_notes || null,
        costPaise,
        targetPaise,
        vendorId ? 'vendor' : 'other',
        vendorId,
        p.purchase_date || new Date().toISOString().slice(0, 10),
        newStatus,
        holderId,
        imei1 && p.brand && p.model_name ? 1 : 0,
        p.shop_location || null
      );

      legacyPhoneToNewDev.set(p.id, devId);
      summary.devices_migrated++;

      // Purchase transaction & ledger entry
      const purTxId = genId('tx');
      const purRef = `MIG-PUR-${String(txSeq++).padStart(4, '0')}`;
      const pDate = p.purchase_date || new Date().toISOString().slice(0, 10);
      targetDb.prepare(`
        INSERT INTO transactions (transaction_id, transaction_reference, transaction_type, contact_id, transaction_date, status, notes, idempotency_key)
        VALUES (?, ?, 'Vendor Stock Purchase', ?, ?, 'active', 'Migrated legacy purchase', ?)
      `).run(purTxId, purRef, vendorId, pDate, `mig_pur_${p.id}`);

      targetDb.prepare(`
        INSERT INTO transaction_items (item_id, transaction_id, device_id, item_direction, item_purpose, item_price_paise)
        VALUES (?, ?, ?, 'IN', 'purchase', ?)
      `).run(genId('itm'), purTxId, devId, costPaise);

      if (vendorId && costPaise > 0) {
        appendLedgerEntry(targetDb, {
          contactId: vendorId,
          accountType: 'Amount to Pay',
          sourceTransactionId: purTxId,
          amountPaise: costPaise,
          entryType: 'Charge',
          reason: `Migrated purchase (${purRef})`,
          entryDate: pDate
        });
      }

      targetDb.prepare(`
        INSERT INTO device_history (history_id, device_id, event_type, related_contact_id, related_transaction_id, previous_status, new_status, event_date, notes)
        VALUES (?, ?, 'Vendor Stock Purchase', ?, ?, NULL, 'In Stock', ?, 'Migrated from legacy DB')
      `).run(genId('hist'), devId, vendorId, purTxId, pDate);
      summary.transactions_migrated++;
    }

    // Migrate Dealer Memos -> Dealer Partner Handover
    for (const m of memos) {
      const contactId = legacyIdToContactId.get(m.dealer_id);
      if (!contactId) continue;
      const items = memoItems.filter(mi => mi.memo_id === m.id);
      if (items.length === 0) continue;

      const txId = genId('tx');
      const txRef = m.memo_number || `MIG-HND-${String(txSeq++).padStart(4, '0')}`;
      const mDate = String(m.issued_at || '').slice(0, 10) || new Date().toISOString().slice(0, 10);

      targetDb.prepare(`
        INSERT INTO transactions (transaction_id, transaction_reference, transaction_type, contact_id, transaction_date, status, notes, idempotency_key)
        VALUES (?, ?, 'Dealer Partner Handover', ?, ?, 'active', ?, ?)
      `).run(txId, txRef, contactId, mDate, m.notes || 'Migrated dealer memo', `mig_memo_${m.id}`);

      let totalPaise = 0;
      for (const itm of items) {
        const devId = legacyPhoneToNewDev.get(itm.phone_id);
        if (!devId) continue;
        const amt = paiseFromInr(itm.agreed_wholesale_price || 0);
        totalPaise += amt;
        targetDb.prepare(`
          INSERT INTO transaction_items (item_id, transaction_id, device_id, item_direction, item_purpose, item_price_paise)
          VALUES (?, ?, ?, 'OUT', 'handover', ?)
        `).run(genId('itm'), txId, devId, amt);
        targetDb.prepare(`
          INSERT INTO device_history (history_id, device_id, event_type, related_contact_id, related_transaction_id, previous_status, new_status, event_date, notes)
          VALUES (?, ?, 'Dealer Partner Handover', ?, ?, 'In Stock', 'With Dealer Partner', ?, 'Migrated memo handover')
        `).run(genId('hist'), devId, contactId, txId, mDate);
      }

      if (totalPaise > 0) {
        appendLedgerEntry(targetDb, {
          contactId,
          accountType: 'Amount to Receive',
          sourceTransactionId: txId,
          amountPaise: totalPaise,
          entryType: 'Charge',
          reason: `Migrated dealer handover (${txRef})`,
          entryDate: mDate
        });
      }
      summary.transactions_migrated++;
    }

    // Migrate Sales -> Customer Sale (and payments)
    for (const s of sales) {
      const contactId = legacyIdToContactId.get(s.customer_id);
      const devId = legacyPhoneToNewDev.get(s.phone_id);
      if (!contactId || !devId) continue;
      const txId = genId('tx');
      const txRef = s.invoice_number || `MIG-SAL-${String(txSeq++).padStart(4, '0')}`;
      const sDate = String(s.sale_date || '').slice(0, 10) || new Date().toISOString().slice(0, 10);
      const totalPaise = paiseFromInr(s.total_amount || s.selling_price || 0);

      targetDb.prepare(`
        INSERT INTO transactions (transaction_id, transaction_reference, transaction_type, contact_id, transaction_date, status, notes, idempotency_key)
        VALUES (?, ?, 'Customer Sale', ?, ?, 'active', ?, ?)
      `).run(txId, txRef, contactId, sDate, s.salesman_notes || 'Migrated legacy sale', `mig_sale_${s.id}`);

      targetDb.prepare(`
        INSERT INTO transaction_items (item_id, transaction_id, device_id, item_direction, item_purpose, item_price_paise)
        VALUES (?, ?, ?, 'OUT', 'sale', ?)
      `).run(genId('itm'), txId, devId, totalPaise);

      if (totalPaise > 0) {
        appendLedgerEntry(targetDb, {
          contactId,
          accountType: 'Amount to Receive',
          sourceTransactionId: txId,
          amountPaise: totalPaise,
          entryType: 'Charge',
          reason: `Migrated customer sale (${txRef})`,
          entryDate: sDate
        });
        const payId = genId('pay');
        const mode = s.payment_mode === 'UPI' ? 'UPI' : s.payment_mode === 'BANK_TRANSFER' ? 'Bank' : s.payment_mode === 'CASH' ? 'Cash' : 'Other';
        targetDb.prepare(`
          INSERT INTO payments (payment_id, contact_id, payment_direction, amount_paise, payment_mode, payment_date, reference_number, related_transaction_id, notes, idempotency_key)
          VALUES (?, ?, 'IN', ?, ?, ?, ?, ?, 'Migrated sale payment', ?)
        `).run(payId, contactId, totalPaise, mode, sDate, s.payment_ref || '', txId, `mig_salepay_${s.id}`);
        appendLedgerEntry(targetDb, {
          contactId,
          accountType: 'Amount to Receive',
          sourceTransactionId: txId,
          sourcePaymentId: payId,
          amountPaise: -totalPaise,
          entryType: 'Payment',
          reason: `Migrated payment (${txRef})`,
          entryDate: sDate
        });
        summary.payments_migrated++;
      }

      targetDb.prepare(`
        INSERT INTO device_history (history_id, device_id, event_type, related_contact_id, related_transaction_id, previous_status, new_status, event_date, notes)
        VALUES (?, ?, 'Customer Sale', ?, ?, 'In Stock', 'Sold', ?, 'Migrated legacy sale')
      `).run(genId('hist'), devId, contactId, txId, sDate);
      summary.transactions_migrated++;
    }

    // Migrate Dealer lump-sum payments
    for (const dp of dealerPayments) {
      const contactId = legacyIdToContactId.get(dp.dealer_id);
      if (!contactId) continue;
      const amt = paiseFromInr(dp.amount || 0);
      if (amt <= 0) continue;
      const payId = genId('pay');
      const pDate = String(dp.created_at || '').slice(0, 10) || new Date().toISOString().slice(0, 10);
      const mode = dp.payment_mode === 'UPI' ? 'UPI' : dp.payment_mode === 'BANK' ? 'Bank' : 'Cash';
      targetDb.prepare(`
        INSERT INTO payments (payment_id, contact_id, payment_direction, amount_paise, payment_mode, payment_date, reference_number, notes, idempotency_key)
        VALUES (?, ?, 'IN', ?, ?, ?, ?, ?, ?)
      `).run(payId, contactId, amt, mode, pDate, dp.payment_ref || '', dp.notes || 'Migrated dealer payment', `mig_dpay_${dp.id}`);
      appendLedgerEntry(targetDb, {
        contactId,
        accountType: 'Amount to Receive',
        sourcePaymentId: payId,
        amountPaise: -amt,
        entryType: 'Payment',
        reason: 'Migrated dealer payment',
        entryDate: pDate
      });
      summary.payments_migrated++;
    }
  })();

  src.close();
  const health = runDataHealthCheck(targetDb);
  return { summary, health };
}

module.exports = { migrateLegacyCopy };
