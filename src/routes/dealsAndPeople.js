const express = require('express');
const { db, genId } = require('../../db');
const { requireAuth } = require('../auth');
const { normalizeDigits, reverseStr, luhnCheck } = require('../imei');
const {
  paiseFromInr,
  formatInr,
  computeContactBalances,
  computeAllContactBalances,
  computeTransactionTotals,
  runDataHealthCheck
} = require('../ledger');
const { executeNewDeal, cancelDeal, settleContactAccounts, addDeviceHistory } = require('../deals');

function cleanPhone(p) {
  return String(p || '').replace(/[^\d+]/g, '').trim();
}

function csvEscape(v) {
  const s = String(v ?? '');
  if (s.includes(',') || s.includes('"') || s.includes('\n')) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function toCsv(headers, rows) {
  return [headers.map(csvEscape).join(','), ...rows.map(r => headers.map(h => csvEscape(r[h])).join(','))].join('\n');
}

function buildDealsAndPeopleRouter() {
  const router = express.Router();

  // ==========================================
  // 1. UNIFIED CONTACTS (PEOPLE) & ROLES
  // ==========================================
  router.get('/api/contacts/check-duplicate', requireAuth({ allowScanner: true }), (req, res) => {
    const name = String(req.query.name || '').trim();
    const phone = cleanPhone(req.query.phone || '');
    const matches = db.prepare(`
      SELECT c.*, GROUP_CONCAT(DISTINCT cr.role) AS roles_csv
      FROM contacts c
      LEFT JOIN contact_roles cr ON cr.contact_id = c.contact_id
      WHERE c.deleted_at IS NULL AND c.is_system = 0
        AND ((? != '' AND c.phone_number = ?) OR (? != '' AND LOWER(c.name) LIKE LOWER(?)))
      GROUP BY c.contact_id
      LIMIT 8
    `).all(phone, phone, name, `%${name}%`);
    res.json({
      matches: matches.map(m => ({ ...m, roles: m.roles_csv ? m.roles_csv.split(',') : [] }))
    });
  });

  router.get('/api/contacts', requireAuth({ allowScanner: true }), (req, res) => {
    try {
      const role = String(req.query.role || 'ALL');
      const onlyPending = req.query.only_pending === 'true';
      const sortBy = String(req.query.sort || 'outstanding');
      const q = String(req.query.q || '').trim().toLowerCase();
      const includeSystem = req.query.include_system === 'true';

      let list = computeAllContactBalances(db).map(c => {
        let isOverdue = false;
        let daysHeldOldest = 0;
        if (c.oldest_held_at) {
          daysHeldOldest = Math.floor((Date.now() - new Date(c.oldest_held_at + 'Z').getTime()) / (24 * 3600 * 1000));
          if (c.due_days > 0 && daysHeldOldest > c.due_days && c.amount_to_receive_paise > 0) isOverdue = true;
        }
        return {
          ...c,
          days_held_oldest: daysHeldOldest,
          is_overdue: isOverdue,
          credit_limit_exceeded: c.credit_limit_paise > 0 && c.amount_to_receive_paise > c.credit_limit_paise
        };
      });

      if (!includeSystem) {
        list = list.filter(c => !c.is_system);
      }
      if (role !== 'ALL') {
        list = list.filter(c => c.roles.includes(role));
      }
      if (q) {
        list = list.filter(c =>
          c.name.toLowerCase().includes(q) ||
          (c.phone_number && c.phone_number.includes(q)) ||
          (c.city && c.city.toLowerCase().includes(q))
        );
      }
      if (onlyPending) {
        list = list.filter(c => c.abs_outstanding_paise > 0 || c.phones_with_dealer > 0);
      }

      if (sortBy === 'receive') list.sort((a, b) => b.amount_to_receive_paise - a.amount_to_receive_paise);
      else if (sortBy === 'pay') list.sort((a, b) => b.amount_to_pay_paise - a.amount_to_pay_paise);
      else if (sortBy === 'name') list.sort((a, b) => a.name.localeCompare(b.name));
      else list.sort((a, b) => b.abs_outstanding_paise - a.abs_outstanding_paise || b.phones_with_dealer - a.phones_with_dealer);

      res.json({ contacts: list });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/api/contacts', requireAuth({ allowScanner: true }), (req, res) => {
    try {
      const b = req.body || {};
      const name = String(b.name || '').trim();
      const phone = cleanPhone(b.phone_number || b.phone || '');
      const roles = Array.isArray(b.roles) && b.roles.length > 0 ? b.roles : ['Customer'];
      if (!name) return res.status(400).json({ error: 'Contact name is required.' });

      if (phone) {
        const existing = db.prepare('SELECT contact_id, name FROM contacts WHERE phone_number = ? AND deleted_at IS NULL AND is_system = 0').get(phone);
        if (existing) {
          return res.status(409).json({
            error: `Contact with phone ${phone} already exists (${existing.name}). Use existing contact instead.`,
            existing_contact_id: existing.contact_id
          });
        }
      }

      const contactId = genId('cnt');
      db.transaction(() => {
        db.prepare(`
          INSERT INTO contacts (contact_id, name, phone_number, alternate_phone, city, address, notes, credit_limit_paise, due_days)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          contactId,
          name,
          phone,
          cleanPhone(b.alternate_phone || ''),
          String(b.city || '').trim(),
          String(b.address || '').trim(),
          String(b.notes || '').trim(),
          paiseFromInr(b.credit_limit_inr || 0),
          Math.max(0, parseInt(b.due_days || 0, 10) || 0)
        );

        const insRole = db.prepare('INSERT OR IGNORE INTO contact_roles (contact_id, role) VALUES (?, ?)');
        for (const r of roles) {
          if (['Customer', 'Vendor', 'Dealer Partner'].includes(r)) insRole.run(contactId, r);
        }
      })();

      const created = db.prepare('SELECT * FROM contacts WHERE contact_id = ?').get(contactId);
      const roleRows = db.prepare('SELECT role FROM contact_roles WHERE contact_id = ?').all(contactId).map(r => r.role);
      res.status(201).json({ success: true, contact: { ...created, roles: roleRows, balances: computeContactBalances(db, contactId) } });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.put('/api/contacts/:id', requireAuth({ allowScanner: false }), (req, res) => {
    try {
      const c = db.prepare('SELECT * FROM contacts WHERE contact_id = ? AND deleted_at IS NULL').get(req.params.id);
      if (!c) return res.status(404).json({ error: 'Contact not found.' });
      if (c.is_system) return res.status(400).json({ error: 'System Walk-in Customer cannot be modified.' });

      const b = req.body || {};
      const phone = b.phone_number !== undefined ? cleanPhone(b.phone_number) : c.phone_number;
      if (phone && phone !== c.phone_number) {
        const dup = db.prepare('SELECT contact_id FROM contacts WHERE phone_number = ? AND contact_id != ? AND deleted_at IS NULL AND is_system = 0').get(phone, c.contact_id);
        if (dup) return res.status(409).json({ error: `Another contact already uses phone ${phone}.` });
      }

      db.transaction(() => {
        db.prepare(`
          UPDATE contacts SET
            name = COALESCE(?, name),
            phone_number = ?,
            alternate_phone = COALESCE(?, alternate_phone),
            city = COALESCE(?, city),
            address = COALESCE(?, address),
            notes = COALESCE(?, notes),
            credit_limit_paise = ?,
            due_days = ?,
            updated_at = datetime('now')
          WHERE contact_id = ?
        `).run(
          b.name !== undefined ? String(b.name).trim() : null,
          phone,
          b.alternate_phone !== undefined ? cleanPhone(b.alternate_phone) : null,
          b.city !== undefined ? String(b.city).trim() : null,
          b.address !== undefined ? String(b.address).trim() : null,
          b.notes !== undefined ? String(b.notes).trim() : null,
          b.credit_limit_inr !== undefined ? paiseFromInr(b.credit_limit_inr) : c.credit_limit_paise,
          b.due_days !== undefined ? Math.max(0, parseInt(b.due_days, 10) || 0) : c.due_days,
          c.contact_id
        );

        if (Array.isArray(b.roles) && b.roles.length > 0) {
          db.prepare('DELETE FROM contact_roles WHERE contact_id = ?').run(c.contact_id);
          const insRole = db.prepare('INSERT OR IGNORE INTO contact_roles (contact_id, role) VALUES (?, ?)');
          for (const r of b.roles) {
            if (['Customer', 'Vendor', 'Dealer Partner'].includes(r)) insRole.run(c.contact_id, r);
          }
        }
      })();
      res.json({ success: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.delete('/api/contacts/:id', requireAuth({ allowScanner: false }), (req, res) => {
    try {
      const c = db.prepare('SELECT * FROM contacts WHERE contact_id = ? AND deleted_at IS NULL').get(req.params.id);
      if (!c) return res.status(404).json({ error: 'Contact not found.' });
      if (c.is_system) return res.status(400).json({ error: 'Cannot delete Walk-in Customer.' });
      const held = db.prepare("SELECT COUNT(*) as c FROM devices WHERE current_holder_contact_id = ? AND current_status = 'With Dealer Partner' AND deleted_at IS NULL").get(c.contact_id).c;
      if (held > 0) return res.status(400).json({ error: `Contact currently holds ${held} phone(s) With Dealer Partner.` });
      const bal = computeContactBalances(db, c.contact_id);
      if (bal.raw_receive_paise !== 0 || bal.raw_pay_paise !== 0) {
        return res.status(400).json({ error: 'Cannot remove contact with non-zero Amount to Receive or Amount to Pay.' });
      }
      db.prepare("UPDATE contacts SET deleted_at = datetime('now'), updated_at = datetime('now') WHERE contact_id = ?").run(c.contact_id);
      res.json({ success: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/api/contacts/:id', requireAuth({ allowScanner: true }), (req, res) => {
    try {
      const contact = db.prepare('SELECT * FROM contacts WHERE contact_id = ? AND deleted_at IS NULL').get(req.params.id);
      if (!contact) return res.status(404).json({ error: 'Contact not found.' });

      const roles = db.prepare('SELECT role FROM contact_roles WHERE contact_id = ?').all(contact.contact_id).map(r => r.role);
      const balances = computeContactBalances(db, contact.contact_id);

      const prof = db.prepare('SELECT dealer_hold_alert_days FROM shop_profile WHERE id = 1').get();
      const holdAlertDays = Number((prof && prof.dealer_hold_alert_days) || 15);

      const devicesHeld = db.prepare(`
        SELECT d.*,
          COALESCE(
            (SELECT t.transaction_date FROM transaction_items ti JOIN transactions t ON t.transaction_id = ti.transaction_id
             WHERE ti.device_id = d.device_id AND t.contact_id = ? AND t.transaction_type = 'Dealer Partner Handover' AND t.status = 'active'
             ORDER BY t.created_at DESC LIMIT 1),
            date(d.updated_at)
          ) AS handover_date,
          CAST((julianday('now') - julianday(COALESCE(
            (SELECT t.transaction_date FROM transaction_items ti JOIN transactions t ON t.transaction_id = ti.transaction_id
             WHERE ti.device_id = d.device_id AND t.contact_id = ? AND t.transaction_type = 'Dealer Partner Handover' AND t.status = 'active'
             ORDER BY t.created_at DESC LIMIT 1),
            d.updated_at
          ))) AS INTEGER) AS days_held
        FROM devices d
        WHERE d.current_holder_contact_id = ? AND d.current_status = 'With Dealer Partner' AND d.deleted_at IS NULL
        ORDER BY days_held DESC, d.updated_at ASC
      `).all(contact.contact_id, contact.contact_id, contact.contact_id).map(d => ({
        ...d,
        agreed_price_paise: Number(d.last_sale_price_paise || d.expected_price_paise || 0),
        is_overdue_hold: Number(d.days_held || 0) > holdAlertDays
      }));

      const dealerSoldDevices = db.prepare(`
        SELECT d.*,
          (SELECT t.transaction_date FROM transaction_items ti JOIN transactions t ON t.transaction_id = ti.transaction_id
           WHERE ti.device_id = d.device_id AND t.contact_id = ? AND t.transaction_type = 'Dealer Partner Confirms Sale' AND t.status = 'active'
           ORDER BY t.created_at DESC LIMIT 1) AS sold_date
        FROM devices d
        WHERE d.current_holder_contact_id = ? AND d.current_status = 'Sold' AND d.deleted_at IS NULL
        ORDER BY d.updated_at DESC LIMIT 100
      `).all(contact.contact_id, contact.contact_id);

      const stillWithHimPaise = devicesHeld.reduce((s, d) => s + d.agreed_price_paise, 0);
      const soldByHimGrossPaise = dealerSoldDevices.reduce((s, d) => s + Number(d.last_sale_price_paise || 0), 0);
      const paymentsReceivedForReceive = db.prepare(`
        SELECT COALESCE(SUM(-amount_paise), 0) AS total
        FROM ledger_entries
        WHERE contact_id = ? AND account_type = 'Amount to Receive' AND entry_type = 'Payment'
      `).get(contact.contact_id).total;
      const soldUnpaidInfoPaise = Math.max(0, balances.amount_to_receive_paise - stillWithHimPaise);

      const vendorDevices = db.prepare(`
        SELECT * FROM devices
        WHERE original_vendor_id = ? AND deleted_at IS NULL
        ORDER BY created_at DESC LIMIT 100
      `).all(contact.contact_id);
      const vendorDefectOrReturned = vendorDevices.filter(d => ['Defective', 'Returned to Vendor'].includes(d.current_status)).length;
      const vendorReturnRatePct = vendorDevices.length > 0 ? Math.round((vendorDefectOrReturned / vendorDevices.length) * 100) : 0;

      const customerDevices = db.prepare(`
        SELECT d.*, ti.item_direction, ti.item_price_paise, t.transaction_reference, t.transaction_date
        FROM transaction_items ti
        JOIN transactions t ON t.transaction_id = ti.transaction_id
        JOIN devices d ON d.device_id = ti.device_id
        WHERE t.contact_id = ? AND t.status = 'active' AND t.transaction_type IN ('Customer Sale', 'Customer Purchase', 'Customer Exchange')
        ORDER BY t.created_at DESC LIMIT 100
      `).all(contact.contact_id);

      const transactions = db.prepare(`
        SELECT t.* FROM transactions t
        WHERE t.contact_id = ?
        ORDER BY t.created_at DESC, t.rowid DESC LIMIT 100
      `).all(contact.contact_id).map(tx => ({
        ...tx,
        totals: computeTransactionTotals(db, tx.transaction_id)
      }));

      const payments = db.prepare(`
        SELECT p.*, t.transaction_reference AS related_ref
        FROM payments p
        LEFT JOIN transactions t ON p.related_transaction_id = t.transaction_id
        WHERE p.contact_id = ?
        ORDER BY p.created_at DESC LIMIT 100
      `).all(contact.contact_id);

      const returns = db.prepare(`
        SELECT t.*, ti.device_id, ti.item_price_paise, d.imei_1, d.brand, d.model
        FROM transactions t
        JOIN transaction_items ti ON ti.transaction_id = t.transaction_id
        JOIN devices d ON d.device_id = ti.device_id
        WHERE t.contact_id = ? AND t.transaction_type IN ('Dealer Partner Return', 'Customer Return', 'Vendor Return')
        ORDER BY t.created_at DESC
      `).all(contact.contact_id);

      const ledgerEntries = db.prepare(`
        SELECT le.*, t.transaction_reference
        FROM ledger_entries le
        LEFT JOIN transactions t ON le.source_transaction_id = t.transaction_id
        WHERE le.contact_id = ?
        ORDER BY le.created_at DESC, le.rowid DESC LIMIT 150
      `).all(contact.contact_id);

      res.json({
        contact: { ...contact, roles },
        balances,
        devices_with_dealer: devicesHeld,
        dealer_sold_devices: dealerSoldDevices,
        dealer_summary: {
          hold_alert_days: holdAlertDays,
          still_with_him_count: devicesHeld.length,
          still_with_him_paise: stillWithHimPaise,
          sold_by_him_gross_paise: soldByHimGrossPaise,
          sold_unpaid_paise: soldUnpaidInfoPaise,
          payments_received_paise: Number(paymentsReceivedForReceive || 0),
          he_owes_paise: balances.amount_to_receive_paise,
          i_owe_credit_paise: balances.receive_credit_paise
        },
        vendor_devices: vendorDevices,
        vendor_return_rate_pct: vendorReturnRatePct,
        customer_devices: customerDevices,
        transactions,
        payments,
        returns,
        ledger_entries: ledgerEntries
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/api/contacts/:id/settle-accounts', requireAuth({ allowScanner: false }), (req, res) => {
    try {
      const { amount_inr, reason, idempotency_key } = req.body || {};
      const resData = settleContactAccounts(db, req.params.id, amount_inr, reason, idempotency_key);
      res.json(resData);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/api/contacts/:id/whatsapp-statement', requireAuth({ allowScanner: false }), (req, res) => {
    const contact = db.prepare('SELECT * FROM contacts WHERE contact_id = ? AND deleted_at IS NULL').get(req.params.id);
    if (!contact) return res.status(404).json({ error: 'Contact not found.' });
    const prof = db.prepare('SELECT shop_name, phone FROM shop_profile WHERE id = 1').get();
    const bal = computeContactBalances(db, contact.contact_id);
    const held = db.prepare("SELECT brand, model, storage, imei_1, internal_code, last_sale_price_paise FROM devices WHERE current_holder_contact_id = ? AND current_status = 'With Dealer Partner' AND deleted_at IS NULL").all(contact.contact_id);

    let text = `*${prof.shop_name} — STATEMENT*\n`;
    text += `Contact: *${contact.name}*\nDate: ${new Date().toLocaleDateString('en-IN')}\n------------------------\n`;
    if (bal.amount_to_receive_paise > 0) text += `Amount to Receive (They owe us): *${formatInr(bal.amount_to_receive_paise)}*\n`;
    if (bal.receive_credit_paise > 0) text += `Credit Balance (We owe them): *${formatInr(bal.receive_credit_paise)}*\n`;
    if (bal.amount_to_pay_paise > 0) text += `Amount to Pay (We owe them): *${formatInr(bal.amount_to_pay_paise)}*\n`;
    if (bal.amount_to_receive_paise === 0 && bal.receive_credit_paise === 0 && bal.amount_to_pay_paise === 0) {
      text += `Status: *Settled (₹0)*\n`;
    }
    if (held.length > 0) {
      text += `\nPhones With Dealer Partner (${held.length}):\n`;
      held.forEach((h, i) => {
        text += `${i + 1}. ${h.brand || 'Phone'} ${h.model || ''} (${h.imei_1 || h.internal_code}) · ${formatInr(h.last_sale_price_paise)}\n`;
      });
    }
    text += `------------------------\nContact: ${prof.phone}`;
    const digits = cleanPhone(contact.phone_number).replace(/\D/g, '');
    const waPhone = digits.length === 10 ? `91${digits}` : digits;
    res.json({ text, whatsapp_link: `https://wa.me/${waPhone}?text=${encodeURIComponent(text)}` });
  });

  // ==========================================
  // 2. ONE-SCREEN NEW DEAL & BILLS
  // ==========================================
  router.post('/api/deals', requireAuth({ allowScanner: true }), (req, res) => {
    try {
      const resData = executeNewDeal(db, req.body || {});
      res.status(resData.duplicate ? 200 : 201).json(resData);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/api/deals/:id/cancel', requireAuth({ allowScanner: false }), (req, res) => {
    try {
      const reason = (req.body && req.body.reason) || '';
      const resData = cancelDeal(db, req.params.id, reason);
      res.json(resData);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.get('/api/deals/:id', requireAuth({ allowScanner: true }), (req, res) => {
    const idOrRef = req.params.id;
    const tx = db.prepare(`
      SELECT t.*, c.name AS contact_name, c.phone_number AS contact_phone, c.city AS contact_city, c.address AS contact_address
      FROM transactions t
      LEFT JOIN contacts c ON t.contact_id = c.contact_id
      WHERE t.transaction_id = ? OR t.transaction_reference = ?
      LIMIT 1
    `).get(idOrRef, idOrRef);
    if (!tx) return res.status(404).json({ error: 'Bill / deal not found.' });

    const items = db.prepare(`
      SELECT ti.*, d.internal_code, d.imei_1, d.imei_2, d.brand, d.model, d.storage, d.colour, d.condition, d.battery_health, d.lock_status
      FROM transaction_items ti
      JOIN devices d ON ti.device_id = d.device_id
      WHERE ti.transaction_id = ?
    `).all(tx.transaction_id);

    const payments = db.prepare('SELECT * FROM payments WHERE related_transaction_id = ? ORDER BY created_at ASC').all(tx.transaction_id);
    const shop = db.prepare('SELECT shop_name, tagline, phone, address, city, warranty_terms FROM shop_profile WHERE id = 1').get();
    const totals = computeTransactionTotals(db, tx.transaction_id);

    res.json({ transaction: tx, items, payments, totals, shop });
  });

  // ==========================================
  // 3. SEARCH, DEVICES, COMPLETE LATER, QUALITY, TRACE, WHATSAPP
  // ==========================================
  router.get('/api/search', requireAuth({ allowScanner: true }), (req, res) => {
    const t0 = Date.now();
    try {
      const qRaw = String(req.query.q || '').trim();
      const status = String(req.query.status || 'ALL');
      const brand = String(req.query.brand || 'ALL');
      const incompleteOnly = req.query.incomplete_only === 'true';
      const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '50', 10)));
      const offset = Math.max(0, parseInt(req.query.offset || '0', 10));

      const conditions = ['d.deleted_at IS NULL'];
      const params = [];

      if (status && status !== 'ALL') {
        conditions.push('d.current_status = ?');
        params.push(status);
      }
      if (brand && brand !== 'ALL') {
        conditions.push('d.brand = ?');
        params.push(brand);
      }
      if (incompleteOnly) {
        conditions.push('d.details_complete = 0');
      }

      if (qRaw) {
        const digitsOnly = normalizeDigits(qRaw);
        const revDigits = reverseStr(digitsOnly);
        const likeQ = `%${qRaw}%`;

        if (digitsOnly.length >= 4 && /^\d+$/.test(qRaw)) {
          conditions.push(`(
            d.imei_1 = ? OR d.imei_2 = ? OR
            d.imei_1 LIKE ? OR d.imei_2 LIKE ? OR
            d.imei_1_rev LIKE ? OR d.imei_2_rev LIKE ? OR
            v.phone_number LIKE ? OR h.phone_number LIKE ?
          )`);
          params.push(
            digitsOnly, digitsOnly,
            digitsOnly + '%', digitsOnly + '%',
            revDigits + '%', revDigits + '%',
            likeQ, likeQ
          );
        } else {
          conditions.push(`(
            d.imei_1 LIKE ? OR d.imei_2 LIKE ? OR d.internal_code LIKE ? OR
            d.brand LIKE ? OR d.model LIKE ? OR
            (COALESCE(d.brand,'') || ' ' || COALESCE(d.model,'')) LIKE ? OR
            v.name LIKE ? OR v.phone_number LIKE ? OR
            h.name LIKE ? OR h.phone_number LIKE ? OR
            EXISTS (
              SELECT 1 FROM transaction_items ti
              JOIN transactions t ON t.transaction_id = ti.transaction_id
              WHERE ti.device_id = d.device_id AND t.transaction_reference LIKE ?
            )
          )`);
          params.push(likeQ, likeQ, likeQ, likeQ, likeQ, likeQ, likeQ, likeQ, likeQ, likeQ, likeQ);
        }
      }

      const whereSql = 'WHERE ' + conditions.join(' AND ');
      const devices = db.prepare(`
        SELECT
          d.*,
          v.name AS original_vendor_name,
          h.name AS current_holder_name,
          CAST((julianday('now') - julianday(d.created_at)) AS INTEGER) AS days_in_stock,
          (SELECT MAX(event_date) FROM device_history dh WHERE dh.device_id = d.device_id) AS last_activity_date
        FROM devices d
        LEFT JOIN contacts v ON d.original_vendor_id = v.contact_id
        LEFT JOIN contacts h ON d.current_holder_contact_id = h.contact_id
        ${whereSql}
        ORDER BY d.updated_at DESC, d.created_at DESC
        LIMIT ? OFFSET ?
      `).all(...params, limit, offset);

      const total = db.prepare(`
        SELECT COUNT(*) AS cnt
        FROM devices d
        LEFT JOIN contacts v ON d.original_vendor_id = v.contact_id
        LEFT JOIN contacts h ON d.current_holder_contact_id = h.contact_id
        ${whereSql}
      `).get(...params).cnt;

      let contacts = [];
      let bills = [];
      if (qRaw) {
        const likeQ = `%${qRaw}%`;
        contacts = computeAllContactBalances(db)
          .filter(c => !c.is_system && (c.name.toLowerCase().includes(qRaw.toLowerCase()) || (c.phone_number && c.phone_number.includes(qRaw))))
          .slice(0, 10);
        bills = db.prepare(`
          SELECT t.*, c.name AS contact_name
          FROM transactions t LEFT JOIN contacts c ON t.contact_id = c.contact_id
          WHERE t.transaction_reference LIKE ? OR c.name LIKE ?
          ORDER BY t.created_at DESC LIMIT 8
        `).all(likeQ, likeQ);
      }

      res.json({ devices, total, contacts, bills, query_ms: Date.now() - t0 });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Fast Inventory Listing endpoint (used by Home Inventory & Remote Owner View)
  router.get('/api/devices', requireAuth({ allowScanner: true }), (req, res) => {
    try {
      const qRaw = String(req.query.q || '').trim();
      const status = String(req.query.status || 'ALL');
      const limit = Math.min(300, Math.max(1, parseInt(req.query.limit || '120', 10)));
      const offset = Math.max(0, parseInt(req.query.offset || '0', 10));

      const conditions = ['d.deleted_at IS NULL'];
      const params = [];

      if (status && status !== 'ALL') {
        if (status === 'INCOMPLETE') {
          conditions.push('d.details_complete = 0');
        } else {
          conditions.push('d.current_status = ?');
          params.push(status);
        }
      }

      if (qRaw) {
        const digitsOnly = normalizeDigits(qRaw);
        const revDigits = reverseStr(digitsOnly);
        const likeQ = `%${qRaw}%`;
        if (digitsOnly.length >= 4 && /^\d+$/.test(qRaw)) {
          conditions.push(`(
            d.imei_1 = ? OR d.imei_2 = ? OR
            d.imei_1 LIKE ? OR d.imei_2 LIKE ? OR
            d.imei_1_rev LIKE ? OR d.imei_2_rev LIKE ?
          )`);
          params.push(digitsOnly, digitsOnly, digitsOnly + '%', digitsOnly + '%', revDigits + '%', revDigits + '%');
        } else {
          conditions.push(`(
            d.imei_1 LIKE ? OR d.imei_2 LIKE ? OR d.internal_code LIKE ? OR
            d.brand LIKE ? OR d.model LIKE ? OR
            (COALESCE(d.brand,'') || ' ' || COALESCE(d.model,'')) LIKE ? OR
            COALESCE(v.name,'') LIKE ? OR COALESCE(h.name,'') LIKE ?
          )`);
          params.push(likeQ, likeQ, likeQ, likeQ, likeQ, likeQ, likeQ, likeQ);
        }
      }

      const devices = db.prepare(`
        SELECT
          d.device_id, d.internal_code, d.imei_1, d.imei_2, d.brand, d.model,
          d.storage, d.colour, d.condition, d.battery_health, d.current_status,
          d.purchase_cost_paise, d.expected_price_paise, d.last_sale_price_paise,
          d.details_complete, d.updated_at, d.created_at,
          v.name AS original_vendor_name,
          h.name AS current_holder_name
        FROM devices d
        LEFT JOIN contacts v ON d.original_vendor_id = v.contact_id
        LEFT JOIN contacts h ON d.current_holder_contact_id = h.contact_id
        WHERE ${conditions.join(' AND ')}
        ORDER BY d.updated_at DESC, d.created_at DESC
        LIMIT ? OFFSET ?
      `).all(...params, limit, offset);

      res.json({ devices, count: devices.length });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Dedicated In-Stock endpoint for Customer Billing: selects by Model Name or IMEI, shows Vendor name, omits purchase_cost_paise.
  router.get('/api/stock/available', requireAuth({ allowScanner: true }), (req, res) => {
    try {
      const qRaw = String(req.query.q || '').trim();
      const limit = Math.min(200, Math.max(10, parseInt(req.query.limit || '100', 10)));
      const conditions = ["d.deleted_at IS NULL", "d.current_status = 'In Stock'"];
      const params = [];

      if (qRaw) {
        const digitsOnly = normalizeDigits(qRaw);
        const revDigits = reverseStr(digitsOnly);
        const likeQ = `%${qRaw}%`;
        if (digitsOnly.length >= 4 && /^\d+$/.test(qRaw)) {
          conditions.push(`(
            d.imei_1 = ? OR d.imei_2 = ? OR
            d.imei_1 LIKE ? OR d.imei_2 LIKE ? OR
            d.imei_1_rev LIKE ? OR d.imei_2_rev LIKE ?
          )`);
          params.push(digitsOnly, digitsOnly, digitsOnly + '%', digitsOnly + '%', revDigits + '%', revDigits + '%');
        } else {
          conditions.push(`(
            d.imei_1 LIKE ? OR d.imei_2 LIKE ? OR d.internal_code LIKE ? OR
            d.brand LIKE ? OR d.model LIKE ? OR
            (COALESCE(d.brand,'') || ' ' || COALESCE(d.model,'')) LIKE ? OR
            COALESCE(d.storage,'') LIKE ? OR
            COALESCE(v.name,'') LIKE ?
          )`);
          params.push(likeQ, likeQ, likeQ, likeQ, likeQ, likeQ, likeQ, likeQ);
        }
      }

      const devices = db.prepare(`
        SELECT
          d.device_id, d.internal_code, d.imei_1, d.imei_2, d.os_type,
          d.brand, d.model, d.storage, d.colour, d.condition, d.grade,
          d.battery_health, d.accessories, d.lock_status, d.known_defects, d.notes,
          d.expected_price_paise, d.last_sale_price_paise, d.source_type,
          d.original_vendor_id, v.name AS original_vendor_name,
          d.purchase_date, d.current_status, d.shop_location,
          CAST((julianday('now') - julianday(d.created_at)) AS INTEGER) AS days_in_stock
        FROM devices d
        LEFT JOIN contacts v ON d.original_vendor_id = v.contact_id
        WHERE ${conditions.join(' AND ')}
        ORDER BY d.brand ASC, d.model ASC, d.updated_at DESC
        LIMIT ?
      `).all(...params, limit);

      res.json({ devices, total: devices.length });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/api/devices/incomplete', requireAuth({ allowScanner: true }), (req, res) => {
    const rows = db.prepare(`
      SELECT d.*, v.name AS original_vendor_name
      FROM devices d
      LEFT JOIN contacts v ON d.original_vendor_id = v.contact_id
      WHERE d.details_complete = 0 AND d.deleted_at IS NULL
      ORDER BY d.created_at DESC
    `).all();
    res.json({ devices: rows });
  });

  router.get('/api/devices/:id', requireAuth({ allowScanner: true }), (req, res) => {
    const key = String(req.params.id).trim();
    const device = db.prepare(`
      SELECT d.*,
        v.name AS original_vendor_name, v.phone_number AS original_vendor_phone,
        h.name AS current_holder_name, h.phone_number AS current_holder_phone,
        CAST((julianday('now') - julianday(d.created_at)) AS INTEGER) AS days_in_stock
      FROM devices d
      LEFT JOIN contacts v ON d.original_vendor_id = v.contact_id
      LEFT JOIN contacts h ON d.current_holder_contact_id = h.contact_id
      WHERE (d.device_id = ? OR d.imei_1 = ? OR d.imei_2 = ? OR d.internal_code = ?) AND d.deleted_at IS NULL
      LIMIT 1
    `).get(key, key, key, key);
    if (!device) return res.status(404).json({ error: 'Phone not found.' });

    const history = db.prepare(`
      SELECT dh.*, c.name AS related_contact_name, t.transaction_reference, t.transaction_type
      FROM device_history dh
      LEFT JOIN contacts c ON dh.related_contact_id = c.contact_id
      LEFT JOIN transactions t ON dh.related_transaction_id = t.transaction_id
      WHERE dh.device_id = ?
      ORDER BY dh.created_at ASC, dh.rowid ASC
    `).all(device.device_id);

    const transactions = db.prepare(`
      SELECT t.*, ti.item_direction, ti.item_purpose, ti.item_price_paise, c.name AS contact_name
      FROM transaction_items ti
      JOIN transactions t ON t.transaction_id = ti.transaction_id
      LEFT JOIN contacts c ON t.contact_id = c.contact_id
      WHERE ti.device_id = ?
      ORDER BY t.created_at ASC, t.rowid ASC
    `).all(device.device_id);

    // Check if Sold via Dealer Partner
    const dealerConfirm = transactions.find(t => t.transaction_type === 'Dealer Partner Confirms Sale' && t.status === 'active');
    const profitPaise = (device.current_status === 'Sold' && device.last_sale_price_paise != null && device.purchase_cost_paise != null)
      ? device.last_sale_price_paise - device.purchase_cost_paise
      : null;

    res.json({
      device: {
        ...device,
        sold_via_dealer_name: dealerConfirm ? dealerConfirm.contact_name : null,
        profit_paise: profitPaise
      },
      history,
      transactions
    });
  });

  router.put('/api/devices/:id', requireAuth({ allowScanner: false }), (req, res) => {
    try {
      const dev = db.prepare('SELECT * FROM devices WHERE device_id = ? AND deleted_at IS NULL').get(req.params.id);
      if (!dev) return res.status(404).json({ error: 'Phone not found.' });

      const b = req.body || {};
      const imei1 = b.imei_1 !== undefined ? (normalizeDigits(b.imei_1) || null) : dev.imei_1;
      const imei2 = b.imei_2 !== undefined ? (normalizeDigits(b.imei_2) || null) : dev.imei_2;

      if (imei1 && !luhnCheck(imei1)) return res.status(400).json({ error: 'IMEI 1 failed 15-digit Luhn validation.' });
      if (imei2 && !luhnCheck(imei2)) return res.status(400).json({ error: 'IMEI 2 failed 15-digit Luhn validation.' });
      if (imei1 && imei2 && imei1 === imei2) return res.status(400).json({ error: 'IMEI 1 and IMEI 2 cannot be identical.' });

      if (imei1) {
        const dup1 = db.prepare('SELECT device_id FROM devices WHERE (imei_1 = ? OR imei_2 = ?) AND device_id != ? AND deleted_at IS NULL').get(imei1, imei1, dev.device_id);
        if (dup1) return res.status(400).json({ error: `IMEI ${imei1} is already assigned to another phone.` });
      }
      if (imei2) {
        const dup2 = db.prepare('SELECT device_id FROM devices WHERE (imei_1 = ? OR imei_2 = ?) AND device_id != ? AND deleted_at IS NULL').get(imei2, imei2, dev.device_id);
        if (dup2) return res.status(400).json({ error: `IMEI ${imei2} is already assigned to another phone.` });
      }

      const brand = b.brand !== undefined ? (String(b.brand).trim() || null) : dev.brand;
      const model = b.model !== undefined ? (String(b.model).trim() || null) : dev.model;
      const completeFlag = (imei1 && brand && model) ? 1 : 0;

      db.transaction(() => {
        db.prepare(`
          UPDATE devices SET
            imei_1 = ?, imei_2 = ?,
            imei_1_rev = ?, imei_2_rev = ?,
            imei_last6 = ?,
            serial_number = COALESCE(?, serial_number),
            os_type = COALESCE(?, os_type),
            brand = ?, model = ?,
            storage = COALESCE(?, storage),
            colour = COALESCE(?, colour),
            condition = COALESCE(?, condition),
            grade = COALESCE(?, grade),
            battery_health = ?,
            accessories = COALESCE(?, accessories),
            lock_status = COALESCE(?, lock_status),
            known_defects = COALESCE(?, known_defects),
            notes = COALESCE(?, notes),
            purchase_cost_paise = ?,
            original_vendor_id = ?,
            expected_price_paise = ?,
            last_sale_price_paise = ?,
            shop_location = COALESCE(?, shop_location),
            details_complete = ?,
            updated_at = datetime('now')
          WHERE device_id = ?
        `).run(
          imei1, imei2,
          imei1 ? reverseStr(imei1) : null, imei2 ? reverseStr(imei2) : null,
          imei1 ? imei1.slice(-6) : null,
          b.serial_number !== undefined ? String(b.serial_number).trim() : null,
          b.os_type !== undefined ? b.os_type : null,
          brand, model,
          b.storage !== undefined ? String(b.storage).trim() : null,
          b.colour !== undefined ? String(b.colour).trim() : null,
          b.condition !== undefined ? b.condition : null,
          b.grade !== undefined ? String(b.grade).trim() : null,
          b.battery_health !== undefined ? (b.battery_health ? parseInt(b.battery_health, 10) : null) : dev.battery_health,
          b.accessories !== undefined ? String(b.accessories).trim() : null,
          b.lock_status !== undefined ? String(b.lock_status).trim() : null,
          b.known_defects !== undefined ? String(b.known_defects).trim() : null,
          b.notes !== undefined ? String(b.notes).trim() : null,
          b.purchase_cost_inr !== undefined ? (b.purchase_cost_inr === '' || b.purchase_cost_inr === null ? null : paiseFromInr(b.purchase_cost_inr)) : dev.purchase_cost_paise,
          b.original_vendor_id !== undefined ? (b.original_vendor_id || null) : dev.original_vendor_id,
          b.expected_price_inr !== undefined ? (b.expected_price_inr === '' || b.expected_price_inr === null ? null : paiseFromInr(b.expected_price_inr)) : dev.expected_price_paise,
          b.last_sale_price_inr !== undefined ? (b.last_sale_price_inr === '' || b.last_sale_price_inr === null ? null : paiseFromInr(b.last_sale_price_inr)) : dev.last_sale_price_paise,
          b.shop_location !== undefined ? String(b.shop_location).trim() : null,
          completeFlag,
          dev.device_id
        );

        addDeviceHistory(db, {
          deviceId: dev.device_id,
          eventType: completeFlag && !dev.details_complete ? 'Details Completed' : 'Details Updated',
          previousStatus: dev.current_status,
          newStatus: dev.current_status,
          notes: `Updated fields: ${Object.keys(b).join(', ')}`
        });
        db.prepare("INSERT INTO audit_log (id, actor, action, entity_type, entity_id, details_json) VALUES (?, 'owner', 'DEVICE_UPDATE', 'device', ?, ?)").run(genId('aud'), dev.device_id, JSON.stringify({ fields: Object.keys(b) }));
      })();
      res.json({ success: true, details_complete: completeFlag });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.delete('/api/devices/:id', requireAuth({ allowScanner: false }), (req, res) => {
    try {
      const dev = db.prepare('SELECT * FROM devices WHERE device_id = ? AND deleted_at IS NULL').get(req.params.id);
      if (!dev) return res.status(404).json({ error: 'Phone not found.' });
      if (dev.current_status === 'With Dealer Partner') {
        return res.status(400).json({ error: 'Phone is currently With Dealer Partner. Take it back before deleting.' });
      }
      const activeSales = db.prepare(`
        SELECT t.transaction_reference FROM transaction_items ti
        JOIN transactions t ON t.transaction_id = ti.transaction_id
        WHERE ti.device_id = ? AND t.status = 'active' AND t.transaction_type IN ('Customer Sale', 'Customer Exchange', 'Dealer Partner Handover')
        LIMIT 1
      `).get(dev.device_id);
      if (activeSales) {
        return res.status(400).json({ error: `Phone is part of active bill ${activeSales.transaction_reference}. Cancel that deal first.` });
      }

      db.transaction(() => {
        db.prepare("UPDATE devices SET deleted_at = datetime('now'), updated_at = datetime('now') WHERE device_id = ?").run(dev.device_id);
        addDeviceHistory(db, {
          deviceId: dev.device_id,
          eventType: 'Deleted from Stock',
          previousStatus: dev.current_status,
          newStatus: dev.current_status,
          notes: 'Deleted by Owner'
        });
        db.prepare("INSERT INTO audit_log (id, actor, action, entity_type, entity_id, details_json) VALUES (?, 'owner', 'DELETE_DEVICE', 'device', ?, ?)")
          .run(genId('aud'), dev.device_id, JSON.stringify({ imei_1: dev.imei_1, brand: dev.brand, model: dev.model }));
      })();
      res.json({ success: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Simplified Quality Card & Trace Dossier (using exact v5 terminology)
  router.get('/api/devices/:id/quality-card', requireAuth({ allowScanner: false }), (req, res) => {
    const dev = db.prepare(`
      SELECT d.*, sh.shop_name, sh.tagline, sh.phone AS shop_phone, sh.address AS shop_address, sh.warranty_terms
      FROM devices d CROSS JOIN shop_profile sh
      WHERE d.device_id = ? AND d.deleted_at IS NULL AND sh.id = 1
    `).get(req.params.id);
    if (!dev) return res.status(404).json({ error: 'Phone not found.' });
    res.json(dev);
  });

  router.get('/api/devices/:id/trace-dossier', requireAuth({ allowScanner: false }), (req, res) => {
    const dev = db.prepare(`
      SELECT d.*,
        v.name AS vendor_name, v.phone_number AS vendor_phone, v.city AS vendor_city, v.address AS vendor_address,
        h.name AS holder_name, h.phone_number AS holder_phone, h.city AS holder_city,
        sh.shop_name, sh.phone AS shop_phone, sh.address AS shop_address, sh.city AS shop_city
      FROM devices d
      LEFT JOIN contacts v ON d.original_vendor_id = v.contact_id
      LEFT JOIN contacts h ON d.current_holder_contact_id = h.contact_id
      CROSS JOIN shop_profile sh
      WHERE d.device_id = ? AND d.deleted_at IS NULL AND sh.id = 1
    `).get(req.params.id);
    if (!dev) return res.status(404).json({ error: 'Phone not found.' });
    const history = db.prepare(`
      SELECT dh.*, c.name AS related_contact_name
      FROM device_history dh LEFT JOIN contacts c ON dh.related_contact_id = c.contact_id
      WHERE dh.device_id = ? ORDER BY dh.created_at ASC
    `).all(dev.device_id);
    res.json({ device: dev, history });
  });

  router.get('/api/broadcast/whatsapp', requireAuth({ allowScanner: false }), (req, res) => {
    const profile = db.prepare('SELECT shop_name, phone, address FROM shop_profile WHERE id = 1').get();
    const devices = db.prepare(`
      SELECT d.*,
        (SELECT COUNT(*) FROM whatsapp_share_log w WHERE w.device_id = d.device_id) AS share_count
      FROM devices d
      WHERE d.current_status = 'In Stock' AND d.deleted_at IS NULL
      ORDER BY d.brand ASC, d.expected_price_paise DESC
    `).all();

    const formatLine = (d) => {
      const price = Math.round((d.expected_price_paise || 0) / 100).toLocaleString('en-IN');
      const spec = [d.storage, d.colour, d.condition].filter(Boolean).join(' · ');
      return `*${d.brand || 'Phone'} ${d.model || ''}* (${spec})\nIMEI: ${d.imei_1 || d.internal_code}\nPrice: *₹${price}*`;
    };

    const broadcast_text = devices.length === 0
      ? 'No In Stock phones available right now.'
      : `*${profile.shop_name} — LIVE STOCK*\n📍 ${profile.address} | 📞 ${profile.phone}\n\n` + devices.map((d, i) => `${i + 1}. ${formatLine(d)}`).join('\n\n');

    res.json({
      devices: devices.map(d => ({ ...d, whatsapp_text: `*${profile.shop_name}*\n${formatLine(d)}\n📞 ${profile.phone}` })),
      broadcast_text
    });
  });

  router.post('/api/broadcast/track', requireAuth({ allowScanner: false }), (req, res) => {
    const { share_type = 'SINGLE_DEVICE', device_id = null, contact_id = null, summary = '' } = req.body || {};
    db.prepare('INSERT INTO whatsapp_share_log (id, share_type, device_id, contact_id, summary) VALUES (?, ?, ?, ?, ?)').run(genId('wlog'), share_type, device_id, contact_id, summary);
    res.json({ success: true });
  });

  // ==========================================
  // 4. STOCK-TAKE & CSV IMPORT
  // ==========================================
  router.post('/api/stock-takes', requireAuth({ allowScanner: false }), (req, res) => {
    const expected = db.prepare("SELECT COUNT(*) as cnt FROM devices WHERE current_status = 'In Stock' AND deleted_at IS NULL").get().cnt;
    const id = genId('st');
    const title = String((req.body && req.body.title) || `Stock-Take ${new Date().toISOString().slice(0, 10)}`);
    db.prepare('INSERT INTO stock_takes (id, title, expected_count) VALUES (?, ?, ?)').run(id, title, expected);
    res.status(201).json({ id, title, expected_count: expected });
  });

  router.post('/api/stock-takes/:id/scan', requireAuth({ allowScanner: true }), (req, res) => {
    const st = db.prepare('SELECT * FROM stock_takes WHERE id = ?').get(req.params.id);
    if (!st || st.status !== 'IN_PROGRESS') return res.status(400).json({ error: 'Active Stock-Take not found.' });
    const imei = normalizeDigits(req.body && req.body.imei);
    if (!luhnCheck(imei)) return res.status(400).json({ error: 'Invalid 15-digit Luhn IMEI.' });
    const dup = db.prepare('SELECT id FROM stock_take_items WHERE stock_take_id = ? AND imei = ?').get(st.id, imei);
    if (dup) return res.json({ duplicate: true, imei });
    const dev = db.prepare('SELECT * FROM devices WHERE (imei_1 = ? OR imei_2 = ?) AND deleted_at IS NULL').get(imei, imei);
    const resultType = dev && dev.current_status === 'In Stock' ? 'MATCHED' : 'UNEXPECTED';
    db.prepare('INSERT INTO stock_take_items (id, stock_take_id, device_id, imei, result) VALUES (?, ?, ?, ?, ?)').run(genId('sti'), st.id, dev ? dev.device_id : null, imei, resultType);
    res.json({ success: true, imei, result: resultType, device: dev || null });
  });

  router.get('/api/stock-takes/:id', requireAuth({ allowScanner: false }), (req, res) => {
    const st = db.prepare('SELECT * FROM stock_takes WHERE id = ?').get(req.params.id);
    if (!st) return res.status(404).json({ error: 'Stock-Take not found.' });
    const scanned = db.prepare(`
      SELECT sti.*, d.brand, d.model, d.current_status
      FROM stock_take_items sti LEFT JOIN devices d ON sti.device_id = d.device_id
      WHERE sti.stock_take_id = ? ORDER BY sti.scanned_at DESC
    `).all(st.id);
    const scannedIds = new Set(scanned.filter(s => s.device_id).map(s => s.device_id));
    const expectedInStock = db.prepare("SELECT device_id, internal_code, imei_1, brand, model, storage, colour FROM devices WHERE current_status = 'In Stock' AND deleted_at IS NULL").all();
    const missing = expectedInStock.filter(d => !scannedIds.has(d.device_id));
    const matched = scanned.filter(s => s.result === 'MATCHED');
    const unexpected = scanned.filter(s => s.result === 'UNEXPECTED');
    res.json({
      stock_take: st,
      summary: { expected_count: expectedInStock.length, matched_count: matched.length, missing_count: missing.length, unexpected_count: unexpected.length },
      matched, missing, unexpected
    });
  });

  router.post('/api/stock-takes/:id/complete', requireAuth({ allowScanner: false }), (req, res) => {
    const st = db.prepare('SELECT * FROM stock_takes WHERE id = ?').get(req.params.id);
    if (!st) return res.status(404).json({ error: 'Not found.' });
    const expected = db.prepare("SELECT device_id FROM devices WHERE current_status = 'In Stock' AND deleted_at IS NULL").all();
    const scanned = db.prepare('SELECT * FROM stock_take_items WHERE stock_take_id = ?').all(st.id);
    const scannedIds = new Set(scanned.filter(s => s.device_id).map(s => s.device_id));
    const matchedCount = scanned.filter(s => s.result === 'MATCHED').length;
    const unexpectedCount = scanned.filter(s => s.result === 'UNEXPECTED').length;
    const missingCount = expected.filter(d => !scannedIds.has(d.device_id)).length;
    db.prepare("UPDATE stock_takes SET status = 'COMPLETED', expected_count = ?, matched_count = ?, missing_count = ?, unexpected_count = ?, completed_at = datetime('now') WHERE id = ?")
      .run(expected.length, matchedCount, missingCount, unexpectedCount, st.id);
    res.json({ success: true, expected_count: expected.length, matched_count: matchedCount, missing_count: missingCount, unexpected_count: unexpectedCount });
  });

  function parseCsv(csvText) {
    const lines = String(csvText || '').replace(/\r\n/g, '\n').split('\n').filter(l => l.trim());
    if (lines.length < 2) return [];
    const splitRow = (line) => {
      const cells = []; let cur = ''; let q = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
        else if (ch === ',' && !q) { cells.push(cur.trim()); cur = ''; }
        else cur += ch;
      }
      cells.push(cur.trim());
      return cells;
    };
    const headers = splitRow(lines[0]).map(h => h.toLowerCase().replace(/[^a-z0-9_]/g, '_'));
    return lines.slice(1).map((line, idx) => {
      const vals = splitRow(line);
      const obj = { _row: idx + 2 };
      headers.forEach((h, i) => { obj[h] = vals[i] || ''; });
      return obj;
    });
  }

  router.post('/api/import/preview', requireAuth({ allowScanner: false }), (req, res) => {
    const rows = parseCsv(req.body && req.body.csv_text);
    if (rows.length === 0) return res.status(400).json({ error: 'CSV requires a header row and data rows.' });
    const seen = new Set();
    const preview = rows.map(r => {
      const imei1 = normalizeDigits(r.imei_1 || r.imei1 || r.imei || '');
      const errors = [];
      if (imei1) {
        if (!luhnCheck(imei1)) errors.push('Invalid 15-digit Luhn IMEI');
        if (seen.has(imei1)) errors.push('Duplicate IMEI in CSV');
        seen.add(imei1);
        if (db.prepare('SELECT device_id FROM devices WHERE (imei_1 = ? OR imei_2 = ?) AND deleted_at IS NULL').get(imei1, imei1)) {
          errors.push('IMEI already exists in database');
        }
      }
      return {
        row: r._row,
        imei_1: imei1 || null,
        brand: r.brand || null,
        model: r.model || r.model_name || null,
        storage: r.storage || null,
        colour: r.colour || null,
        price_inr: r.purchase_cost || r.cost_price || '',
        expected_price_inr: r.expected_price || r.target_price || '',
        vendor_name: r.vendor_name || '',
        vendor_phone: cleanPhone(r.vendor_phone || ''),
        valid: errors.length === 0,
        errors
      };
    });
    res.json({ total: preview.length, valid_count: preview.filter(p => p.valid).length, invalid_count: preview.filter(p => !p.valid).length, rows: preview });
  });

  router.post('/api/import/commit', requireAuth({ allowScanner: false }), (req, res) => {
    try {
      const rows = (req.body && req.body.rows) || [];
      if (!Array.isArray(rows) || rows.length === 0) return res.status(400).json({ error: 'No rows to import.' });
      const groupedByVendor = new Map();
      for (const r of rows) {
        const key = `${r.vendor_phone || ''}|${r.vendor_name || ''}`;
        if (!groupedByVendor.has(key)) groupedByVendor.set(key, []);
        groupedByVendor.get(key).push(r);
      }
      let imported = 0;
      db.transaction(() => {
        for (const [key, items] of groupedByVendor.entries()) {
          const sample = items[0];
          const dealRes = executeNewDeal(db, {
            deal_type: 'Add Stock (Vendor)',
            new_contact: sample.vendor_name ? { name: sample.vendor_name, phone_number: sample.vendor_phone } : null,
            phones_in: items,
            notes: 'CSV import',
            idempotency_key: genId('csv')
          });
          if (!dealRes.duplicate) imported += items.length;
        }
      })();
      res.json({ success: true, imported_count: imported });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ==========================================
  // 5. HOME DASHBOARD, REPORTS, HEALTH CHECK & EXPORTS
  // ==========================================
  router.get('/api/dashboard/home', requireAuth({ allowScanner: true }), (req, res) => {
    try {
      const stock = db.prepare(`
        SELECT
          COUNT(CASE WHEN current_status = 'In Stock' THEN 1 END) AS in_stock_count,
          COUNT(CASE WHEN current_status = 'With Dealer Partner' THEN 1 END) AS with_dealer_count,
          COUNT(CASE WHEN current_status = 'Defective' THEN 1 END) AS defective_count,
          COUNT(CASE WHEN details_complete = 0 THEN 1 END) AS incomplete_count,
          COALESCE(SUM(CASE WHEN current_status = 'In Stock' THEN COALESCE(purchase_cost_paise, 0) ELSE 0 END), 0) AS in_stock_cost_paise
        FROM devices WHERE deleted_at IS NULL
      `).get();

      const balances = computeAllContactBalances(db);
      const totalReceive = balances.reduce((s, b) => s + b.amount_to_receive_paise, 0);
      const totalPay = balances.reduce((s, b) => s + b.amount_to_pay_paise, 0);
      const dealerReceive = balances
        .filter(b => b.roles.includes('Dealer Partner'))
        .reduce((s, b) => s + b.amount_to_receive_paise, 0);

      const topBalances = balances
        .filter(b => !b.is_system && b.abs_outstanding_paise > 0)
        .sort((a, b) => b.abs_outstanding_paise - a.abs_outstanding_paise)
        .slice(0, 5);

      const todayDeals = db.prepare("SELECT COUNT(*) as c FROM transactions WHERE status = 'active' AND date(transaction_date) = date('now', 'localtime')").get().c;
      const todayPay = db.prepare(`
        SELECT
          COALESCE(SUM(CASE WHEN p.payment_direction = 'IN' THEN p.amount_paise ELSE 0 END), 0) AS cash_in_paise,
          COALESCE(SUM(CASE WHEN p.payment_direction = 'OUT' THEN p.amount_paise ELSE 0 END), 0) AS cash_out_paise
        FROM payments p
        LEFT JOIN transactions t ON t.transaction_id = p.related_transaction_id
        WHERE (t.status IS NULL OR t.status = 'active')
          AND date(p.payment_date) = date('now', 'localtime')
      `).get();

      const recentActivity = db.prepare(`
        SELECT t.*, c.name AS contact_name
        FROM transactions t
        LEFT JOIN contacts c ON t.contact_id = c.contact_id
        ORDER BY t.created_at DESC, t.rowid DESC LIMIT 12
      `).all().map(t => ({ ...t, totals: computeTransactionTotals(db, t.transaction_id) }));

      const pendingScansCount = db.prepare("SELECT COUNT(*) as c FROM pending_scans WHERE status = 'PENDING'").get().c;

      res.json({
        stock,
        financials: {
          amount_to_receive_paise: totalReceive,
          amount_to_pay_paise: totalPay,
          dealer_receive_paise: dealerReceive
        },
        today: { deals_count: todayDeals, cash_in_paise: todayPay.cash_in_paise, cash_out_paise: todayPay.cash_out_paise },
        top_balances: topBalances,
        recent_activity: recentActivity,
        pending_scans_count: pendingScansCount
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/api/reports/overview', requireAuth({ allowScanner: false }), (req, res) => {
    try {
      const period = String(req.query.period || '30d');
      let dateClause = '';
      let payDateClause = '';
      if (period === 'today') {
        dateClause = "AND date(t.transaction_date) = date('now', 'localtime')";
        payDateClause = "AND date(p.payment_date) = date('now', 'localtime')";
      } else if (period === '7d') {
        dateClause = "AND date(t.transaction_date) >= date('now', 'localtime', '-6 days')";
        payDateClause = "AND date(p.payment_date) >= date('now', 'localtime', '-6 days')";
      } else if (period === '30d') {
        dateClause = "AND date(t.transaction_date) >= date('now', 'localtime', '-29 days')";
        payDateClause = "AND date(p.payment_date) >= date('now', 'localtime', '-29 days')";
      }

      const soldRows = db.prepare(`
        SELECT ti.item_price_paise, ti.list_price_paise, ti.discount_paise,
               d.brand, d.model, d.purchase_cost_paise,
               t.transaction_date, t.transaction_type
        FROM transaction_items ti
        JOIN transactions t ON t.transaction_id = ti.transaction_id
        JOIN devices d ON d.device_id = ti.device_id
        WHERE t.status = 'active'
          AND ti.item_direction = 'OUT'
          AND t.transaction_type IN ('Customer Sale', 'Customer Exchange', 'Dealer Partner Confirms Sale')
          ${dateClause}
      `).all();

      const billDiscRow = db.prepare(`
        SELECT COALESCE(SUM(t.bill_discount_paise), 0) AS bill_disc
        FROM transactions t
        WHERE t.status = 'active'
          AND t.transaction_type IN ('Customer Sale', 'Customer Exchange', 'Dealer Partner Confirms Sale')
          ${dateClause}
      `).get();

      const grossSalesPaise = soldRows.reduce((s, r) => s + Number(r.item_price_paise || 0), 0);
      const billDiscountPaise = Number(billDiscRow?.bill_disc || 0);
      const revenuePaise = Math.max(0, grossSalesPaise - billDiscountPaise);
      const costPaise = soldRows.reduce((s, r) => s + Number(r.purchase_cost_paise || 0), 0);
      const profitPaise = revenuePaise - costPaise;
      const itemDiscPaise = soldRows.reduce((s, r) => s + Number(r.discount_paise || 0), 0);
      const totalDiscountPaise = itemDiscPaise + billDiscountPaise;
      const unitsSold = soldRows.length;

      const purchasedCount = db.prepare(`
        SELECT COUNT(*) AS c
        FROM transaction_items ti
        JOIN transactions t ON t.transaction_id = ti.transaction_id
        WHERE t.status = 'active'
          AND ti.item_direction = 'IN'
          AND t.transaction_type IN ('Vendor Stock Purchase', 'Customer Purchase', 'Customer Exchange')
          ${dateClause}
      `).get().c;

      const payStats = db.prepare(`
        SELECT
          COALESCE(SUM(CASE WHEN p.payment_direction = 'IN' THEN p.amount_paise ELSE 0 END), 0) AS cash_in_paise,
          COALESCE(SUM(CASE WHEN p.payment_direction = 'OUT' THEN p.amount_paise ELSE 0 END), 0) AS cash_out_paise
        FROM payments p
        LEFT JOIN transactions t ON t.transaction_id = p.related_transaction_id
        WHERE (t.status IS NULL OR t.status = 'active')
          ${payDateClause}
      `).get();

      const returnsRow = db.prepare(`
        SELECT COUNT(*) AS cnt, COALESCE(SUM(ti.item_price_paise), 0) AS total_paise
        FROM transactions t
        JOIN transaction_items ti ON ti.transaction_id = t.transaction_id
        WHERE t.status = 'active'
          AND t.transaction_type IN ('Customer Return', 'Dealer Partner Return', 'Vendor Return')
          ${dateClause}
      `).get();

      // Brand breakdown
      const brandMap = new Map();
      for (const r of soldRows) {
        const b = (r.brand || 'Other').trim();
        const cur = brandMap.get(b) || { brand: b, units: 0, revenue_paise: 0, profit_paise: 0 };
        cur.units += 1;
        cur.revenue_paise += Number(r.item_price_paise || 0);
        cur.profit_paise += Number(r.item_price_paise || 0) - Number(r.purchase_cost_paise || 0);
        brandMap.set(b, cur);
      }
      const topBrands = [...brandMap.values()].sort((a, b) => b.revenue_paise - a.revenue_paise).slice(0, 8);

      // Daily trend
      const trendMap = new Map();
      for (const r of soldRows) {
        const dt = r.transaction_date || 'Unknown';
        const cur = trendMap.get(dt) || { date: dt, units: 0, revenue_paise: 0, profit_paise: 0 };
        cur.units += 1;
        cur.revenue_paise += Number(r.item_price_paise || 0);
        cur.profit_paise += Number(r.item_price_paise || 0) - Number(r.purchase_cost_paise || 0);
        trendMap.set(dt, cur);
      }
      const dailyTrend = [...trendMap.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-14);

      res.json({
        period,
        kpis: {
          revenue_paise: revenuePaise,
          profit_paise: profitPaise,
          margin_pct: revenuePaise > 0 ? Math.round((profitPaise / revenuePaise) * 1000) / 10 : 0,
          units_sold: unitsSold,
          units_purchased: purchasedCount,
          cash_in_paise: payStats.cash_in_paise,
          cash_out_paise: payStats.cash_out_paise,
          discounts_paise: totalDiscountPaise,
          returns_count: returnsRow.cnt,
          returns_paise: returnsRow.total_paise
        },
        top_brands: topBrands,
        daily_trend: dailyTrend
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.get('/api/reports/balances-ageing', requireAuth({ allowScanner: false }), (req, res) => {
    const rows = computeAllContactBalances(db).filter(c => !c.is_system && c.abs_outstanding_paise > 0).map(c => {
      const oldest = db.prepare("SELECT MIN(entry_date) AS dt FROM ledger_entries WHERE contact_id = ? AND entry_type = 'Charge'").get(c.contact_id);
      const ageDays = oldest && oldest.dt ? Math.max(0, Math.floor((Date.now() - new Date(oldest.dt).getTime()) / (24 * 3600 * 1000))) : 0;
      const bucket = ageDays <= 30 ? '0-30' : ageDays <= 60 ? '31-60' : '60+';
      return { ...c, age_days: ageDays, ageing_bucket: bucket };
    });
    res.json({ contacts: rows });
  });

  router.get('/api/reports/stock-age', requireAuth({ allowScanner: false }), (req, res) => {
    const prof = db.prepare('SELECT dead_stock_threshold_days FROM shop_profile WHERE id = 1').get();
    const threshold = (prof && prof.dead_stock_threshold_days) || 25;
    const devices = db.prepare(`
      SELECT d.*, v.name AS original_vendor_name,
        CAST((julianday('now') - julianday(d.created_at)) AS INTEGER) AS days_in_stock
      FROM devices d LEFT JOIN contacts v ON d.original_vendor_id = v.contact_id
      WHERE d.current_status = 'In Stock' AND d.deleted_at IS NULL
      ORDER BY days_in_stock DESC
    `).all();
    res.json({ threshold_days: threshold, devices });
  });

  router.get('/api/reports/profit', requireAuth({ allowScanner: false }), (req, res) => {
    // Excludes returns & cancelled deals from sales/profit!
    const rows = db.prepare(`
      SELECT t.transaction_id, t.transaction_reference, t.transaction_type, t.transaction_date,
             c.name AS contact_name, d.device_id, d.imei_1, d.internal_code, d.brand, d.model,
             ti.item_price_paise AS sale_price_paise, COALESCE(d.purchase_cost_paise, 0) AS cost_paise,
             (ti.item_price_paise - COALESCE(d.purchase_cost_paise, 0)) AS profit_paise
      FROM transaction_items ti
      JOIN transactions t ON t.transaction_id = ti.transaction_id
      JOIN devices d ON d.device_id = ti.device_id
      LEFT JOIN contacts c ON t.contact_id = c.contact_id
      WHERE t.status = 'active'
        AND ti.item_direction = 'OUT'
        AND ti.item_purpose IN ('sale', 'handover')
        AND NOT EXISTS (
          SELECT 1 FROM transaction_items ret_i
          JOIN transactions ret_t ON ret_t.transaction_id = ret_i.transaction_id
          WHERE ret_i.device_id = ti.device_id AND ret_t.linked_transaction_id = t.transaction_id
            AND ret_t.transaction_type IN ('Dealer Partner Return', 'Customer Return') AND ret_t.status = 'active'
        )
      ORDER BY t.transaction_date DESC, t.created_at DESC
    `).all();

    const billDiscountsPaise = db.prepare(`
      SELECT COALESCE(SUM(t.bill_discount_paise), 0) AS total
      FROM transactions t
      WHERE t.status = 'active' AND t.bill_discount_paise > 0
        AND t.transaction_type IN ('Customer Sale', 'Customer Exchange', 'Dealer Partner Handover')
    `).get().total;

    const totalRevenue = Math.max(0, rows.reduce((s, r) => s + r.sale_price_paise, 0) - Number(billDiscountsPaise || 0));
    const totalCost = rows.reduce((s, r) => s + r.cost_paise, 0);
    res.json({
      items: rows,
      bill_discounts_paise: Number(billDiscountsPaise || 0),
      total_revenue_paise: totalRevenue,
      total_cost_paise: totalCost,
      total_profit_paise: totalRevenue - totalCost
    });
  });

  router.get('/api/reports/discounts', requireAuth({ allowScanner: false }), (req, res) => {
    const itemRows = db.prepare(`
      SELECT t.transaction_id, t.transaction_reference, t.transaction_type, t.transaction_date,
             COALESCE(t.given_in_mode, 'OWNER') AS given_in_mode,
             c.name AS contact_name, d.device_id, d.imei_1, d.internal_code, d.brand, d.model,
             COALESCE(ti.list_price_paise, ti.item_price_paise) AS list_price_paise,
             ti.item_price_paise AS final_price_paise,
             COALESCE(ti.discount_paise, 0) AS discount_paise,
             COALESCE(ti.discount_reason, '') AS discount_reason
      FROM transaction_items ti
      JOIN transactions t ON t.transaction_id = ti.transaction_id
      JOIN devices d ON d.device_id = ti.device_id
      LEFT JOIN contacts c ON t.contact_id = c.contact_id
      WHERE t.status = 'active' AND ti.item_direction = 'OUT' AND COALESCE(ti.discount_paise, 0) > 0
      ORDER BY t.transaction_date DESC, t.created_at DESC
    `).all();

    const billRows = db.prepare(`
      SELECT t.transaction_id, t.transaction_reference, t.transaction_type, t.transaction_date,
             COALESCE(t.given_in_mode, 'OWNER') AS given_in_mode,
             c.name AS contact_name, NULL AS device_id, '' AS imei_1, '' AS internal_code,
             'Whole Bill' AS brand, 'Round-off / Extra Discount' AS model,
             t.bill_discount_paise AS list_price_paise,
             0 AS final_price_paise,
             t.bill_discount_paise AS discount_paise,
             COALESCE(t.bill_discount_reason, '') AS discount_reason
      FROM transactions t
      LEFT JOIN contacts c ON t.contact_id = c.contact_id
      WHERE t.status = 'active' AND COALESCE(t.bill_discount_paise, 0) > 0
      ORDER BY t.transaction_date DESC, t.created_at DESC
    `).all();

    const auditFlags = db.prepare(`
      SELECT entity_id, details_json FROM audit_log WHERE action = 'DISCOUNT_GIVEN'
    `).all();
    const flagMap = new Map();
    for (const a of auditFlags) {
      try { flagMap.set(a.entity_id, JSON.parse(a.details_json || '{}')); } catch {}
    }

    const combined = [...itemRows, ...billRows].map(r => {
      const aud = flagMap.get(r.transaction_id) || {};
      const pct = r.list_price_paise > 0 ? Math.round((r.discount_paise / r.list_price_paise) * 10000) / 100 : 0;
      return {
        ...r,
        discount_percent: pct,
        exceeded_threshold: Boolean(aud.exceeded_threshold)
      };
    }).sort((a, b) => String(b.transaction_date).localeCompare(String(a.transaction_date)));

    const byDayMap = new Map();
    const byMonthMap = new Map();
    for (const r of combined) {
      const day = String(r.transaction_date).slice(0, 10);
      const month = day.slice(0, 7);
      byDayMap.set(day, (byDayMap.get(day) || 0) + r.discount_paise);
      byMonthMap.set(month, (byMonthMap.get(month) || 0) + r.discount_paise);
    }

    res.json({
      items: combined,
      by_day: [...byDayMap.entries()].map(([date, total_discount_paise]) => ({ date, total_discount_paise })),
      by_month: [...byMonthMap.entries()].map(([month, total_discount_paise]) => ({ month, total_discount_paise })),
      total_discount_paise: combined.reduce((s, r) => s + r.discount_paise, 0),
      staff_discount_paise: combined.filter(r => r.given_in_mode === 'STAFF').reduce((s, r) => s + r.discount_paise, 0),
      owner_discount_paise: combined.filter(r => r.given_in_mode !== 'STAFF').reduce((s, r) => s + r.discount_paise, 0)
    });
  });

  router.get('/api/reports/daily', requireAuth({ allowScanner: false }), (req, res) => {
    const dt = req.query.date || new Date().toISOString().slice(0, 10);
    const deals = db.prepare(`
      SELECT t.*, c.name AS contact_name
      FROM transactions t LEFT JOIN contacts c ON t.contact_id = c.contact_id
      WHERE date(t.transaction_date) = date(?)
      ORDER BY t.created_at DESC
    `).all(dt).map(t => ({ ...t, totals: computeTransactionTotals(db, t.transaction_id) }));
    const pays = db.prepare(`
      SELECT p.*, c.name AS contact_name
      FROM payments p LEFT JOIN contacts c ON p.contact_id = c.contact_id
      WHERE date(p.payment_date) = date(?)
      ORDER BY p.created_at DESC
    `).all(dt);
    res.json({ date: dt, deals, payments: pays });
  });

  router.get('/api/reports/returns', requireAuth({ allowScanner: false }), (req, res) => {
    const rows = db.prepare(`
      SELECT t.transaction_id, t.transaction_reference, t.transaction_type, t.transaction_date, t.status,
             c.name AS contact_name, d.imei_1, d.internal_code, d.brand, d.model,
             ti.item_price_paise, ti.condition_at_transaction
      FROM transactions t
      JOIN transaction_items ti ON ti.transaction_id = t.transaction_id
      JOIN devices d ON d.device_id = ti.device_id
      LEFT JOIN contacts c ON t.contact_id = c.contact_id
      WHERE t.transaction_type IN ('Dealer Partner Return', 'Customer Return', 'Vendor Return')
      ORDER BY t.created_at DESC
    `).all();
    res.json({ returns: rows });
  });

  router.get('/api/reports/health-check', requireAuth({ allowScanner: false }), (req, res) => {
    res.json(runDataHealthCheck(db));
  });

  router.get('/api/export/:kind.csv', requireAuth({ allowScanner: false }), (req, res) => {
    const kind = req.params.kind;
    const today = new Date().toISOString().slice(0, 10);
    let csv = '';

    if (kind === 'stock') {
      const rows = db.prepare(`
        SELECT d.device_id, d.internal_code, d.imei_1, d.imei_2, d.brand, d.model, d.storage, d.colour, d.condition,
               ROUND(COALESCE(d.purchase_cost_paise,0)/100.0, 2) AS purchase_cost_inr,
               ROUND(COALESCE(d.expected_price_paise,0)/100.0, 2) AS expected_price_inr,
               d.current_status, v.name AS vendor_name, h.name AS holder_name, d.purchase_date
        FROM devices d
        LEFT JOIN contacts v ON d.original_vendor_id = v.contact_id
        LEFT JOIN contacts h ON d.current_holder_contact_id = h.contact_id
        WHERE d.deleted_at IS NULL ORDER BY d.created_at DESC
      `).all();
      csv = toCsv(['device_id', 'internal_code', 'imei_1', 'imei_2', 'brand', 'model', 'storage', 'colour', 'condition', 'purchase_cost_inr', 'expected_price_inr', 'current_status', 'vendor_name', 'holder_name', 'purchase_date'], rows);
    } else if (kind === 'contacts') {
      const rows = computeAllContactBalances(db).filter(c => !c.is_system).map(c => ({
        contact_id: c.contact_id, name: c.name, roles: c.roles.join(' | '), phone_number: c.phone_number, city: c.city,
        amount_to_receive_inr: (c.amount_to_receive_paise / 100).toFixed(2),
        amount_to_pay_inr: (c.amount_to_pay_paise / 100).toFixed(2)
      }));
      csv = toCsv(['contact_id', 'name', 'roles', 'phone_number', 'city', 'amount_to_receive_inr', 'amount_to_pay_inr'], rows);
    } else if (kind === 'bills') {
      const rows = db.prepare(`
        SELECT t.transaction_reference, t.transaction_type, t.transaction_date, t.status, c.name AS contact_name, t.notes
        FROM transactions t LEFT JOIN contacts c ON t.contact_id = c.contact_id ORDER BY t.created_at DESC
      `).all();
      csv = toCsv(['transaction_reference', 'transaction_type', 'transaction_date', 'status', 'contact_name', 'notes'], rows);
    } else if (kind === 'payments') {
      const rows = db.prepare(`
        SELECT p.payment_id, p.payment_date, p.payment_direction, ROUND(p.amount_paise/100.0, 2) AS amount_inr,
               p.payment_mode, p.reference_number, c.name AS contact_name, p.notes
        FROM payments p LEFT JOIN contacts c ON p.contact_id = c.contact_id ORDER BY p.created_at DESC
      `).all();
      csv = toCsv(['payment_id', 'payment_date', 'payment_direction', 'amount_inr', 'payment_mode', 'reference_number', 'contact_name', 'notes'], rows);
    } else if (kind === 'ledger') {
      const rows = db.prepare(`
        SELECT le.ledger_entry_id, le.entry_date, c.name AS contact_name, le.account_type, le.entry_type,
               ROUND(le.amount_paise/100.0, 2) AS amount_inr, le.reason, t.transaction_reference
        FROM ledger_entries le
        JOIN contacts c ON le.contact_id = c.contact_id
        LEFT JOIN transactions t ON le.source_transaction_id = t.transaction_id
        ORDER BY le.created_at DESC
      `).all();
      csv = toCsv(['ledger_entry_id', 'entry_date', 'contact_name', 'account_type', 'entry_type', 'amount_inr', 'reason', 'transaction_reference'], rows);
    } else if (kind === 'returns') {
      const rows = db.prepare(`
        SELECT t.transaction_reference, t.transaction_type, t.transaction_date, c.name AS contact_name,
               d.imei_1, d.brand, d.model, ROUND(ti.item_price_paise/100.0, 2) AS amount_inr
        FROM transactions t
        JOIN transaction_items ti ON ti.transaction_id = t.transaction_id
        JOIN devices d ON d.device_id = ti.device_id
        LEFT JOIN contacts c ON t.contact_id = c.contact_id
        WHERE t.transaction_type IN ('Dealer Partner Return', 'Customer Return', 'Vendor Return')
        ORDER BY t.created_at DESC
      `).all();
      csv = toCsv(['transaction_reference', 'transaction_type', 'transaction_date', 'contact_name', 'imei_1', 'brand', 'model', 'amount_inr'], rows);
    } else {
      return res.status(404).json({ error: 'Unknown export type.' });
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="minty_${kind}_${today}.csv"`);
    res.send(csv);
  });

  return router;
}

module.exports = { buildDealsAndPeopleRouter };
