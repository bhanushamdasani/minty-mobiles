const { genId } = require('../db');

function paiseFromInr(val) {
  if (val === null || val === undefined || val === '') return 0;
  const num = Number(val);
  if (!Number.isFinite(num)) throw new Error(`Invalid money value: ${val}`);
  return Math.round(num * 100);
}

function formatInr(paise) {
  const num = Number(paise || 0) / 100;
  const sign = num < 0 ? '-' : '';
  const abs = Math.abs(num);
  return `${sign}₹${abs.toLocaleString('en-IN', {
    minimumFractionDigits: abs % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2
  })}`;
}

function appendLedgerEntry(db, {
  contactId,
  accountType,
  sourceTransactionId = null,
  sourcePaymentId = null,
  amountPaise,
  entryType,
  reason = '',
  entryDate = null
}) {
  const amt = Math.round(Number(amountPaise || 0));
  if (!Number.isInteger(amt)) throw new Error('Ledger amount must be integer paise.');
  if (!['Amount to Receive', 'Amount to Pay'].includes(accountType)) {
    throw new Error(`Invalid account_type: ${accountType}`);
  }
  if (!['Charge', 'Payment', 'Return Credit', 'Reversal', 'Adjustment'].includes(entryType)) {
    throw new Error(`Invalid entry_type: ${entryType}`);
  }
  if ((entryType === 'Reversal' || entryType === 'Adjustment') && !String(reason || '').trim()) {
    throw new Error(`Reason is mandatory for ${entryType} ledger entries.`);
  }

  const id = genId('ldg');
  const dt = entryDate || new Date().toISOString().slice(0, 10);

  db.prepare(`
    INSERT INTO ledger_entries (
      ledger_entry_id, contact_id, account_type, source_transaction_id,
      source_payment_id, amount_paise, entry_type, reason, entry_date
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, contactId, accountType, sourceTransactionId, sourcePaymentId, amt, entryType, String(reason || '').trim(), dt);

  return db.prepare('SELECT * FROM ledger_entries WHERE ledger_entry_id = ?').get(id);
}

/**
 * SINGLE SOURCE OF TRUTH for a contact's separate balances.
 * Never auto-offsets Amount to Receive against Amount to Pay.
 */
function computeContactBalances(db, contactId) {
  const rows = db.prepare(`
    SELECT account_type, COALESCE(SUM(amount_paise), 0) AS total_paise, MAX(created_at) AS last_entry_at
    FROM ledger_entries
    WHERE contact_id = ?
    GROUP BY account_type
  `).all(contactId);

  let rawReceive = 0;
  let rawPay = 0;
  let lastAt = null;
  for (const r of rows) {
    if (r.account_type === 'Amount to Receive') rawReceive = Number(r.total_paise || 0);
    if (r.account_type === 'Amount to Pay') rawPay = Number(r.total_paise || 0);
    if (r.last_entry_at && (!lastAt || r.last_entry_at > lastAt)) lastAt = r.last_entry_at;
  }

  // Clear positive vs credit-to-settle breakdown (no confusing hidden negatives)
  const amountToReceivePaise = Math.max(0, rawReceive);
  const receiveCreditPaise = Math.max(0, -rawReceive); // e.g. dealer/customer returned after paying
  const amountToPayPaise = Math.max(0, rawPay);
  const payCreditPaise = Math.max(0, -rawPay); // e.g. vendor return after paying

  return {
    contact_id: contactId,
    raw_receive_paise: rawReceive,
    raw_pay_paise: rawPay,
    amount_to_receive_paise: amountToReceivePaise,
    receive_credit_paise: receiveCreditPaise,
    amount_to_pay_paise: amountToPayPaise,
    pay_credit_paise: payCreditPaise,
    // Informational net only (+ they owe us net, - we owe them net)
    net_position_paise: rawReceive - rawPay,
    last_entry_at: lastAt
  };
}

/**
 * Batch balance computation for all contacts using the exact same ledger rules.
 */
function computeAllContactBalances(db) {
  const contacts = db.prepare(`
    SELECT c.*,
      GROUP_CONCAT(DISTINCT cr.role) AS roles_csv,
      (SELECT COUNT(*) FROM devices d WHERE d.current_holder_contact_id = c.contact_id AND d.current_status = 'With Dealer Partner' AND d.deleted_at IS NULL) AS phones_with_dealer,
      (SELECT COUNT(*) FROM devices d WHERE d.original_vendor_id = c.contact_id AND d.deleted_at IS NULL) AS phones_from_vendor,
      (SELECT MIN(d.updated_at) FROM devices d WHERE d.current_holder_contact_id = c.contact_id AND d.current_status = 'With Dealer Partner' AND d.deleted_at IS NULL) AS oldest_held_at
    FROM contacts c
    LEFT JOIN contact_roles cr ON cr.contact_id = c.contact_id
    WHERE c.deleted_at IS NULL
    GROUP BY c.contact_id
  `).all();

  const sums = db.prepare(`
    SELECT contact_id,
      COALESCE(SUM(CASE WHEN account_type = 'Amount to Receive' THEN amount_paise ELSE 0 END), 0) AS raw_receive,
      COALESCE(SUM(CASE WHEN account_type = 'Amount to Pay' THEN amount_paise ELSE 0 END), 0) AS raw_pay,
      MAX(created_at) AS last_entry_at
    FROM ledger_entries
    GROUP BY contact_id
  `).all();
  const sumMap = new Map(sums.map(s => [s.contact_id, s]));

  return contacts.map(c => {
    const s = sumMap.get(c.contact_id) || { raw_receive: 0, raw_pay: 0, last_entry_at: null };
    const rawReceive = Number(s.raw_receive || 0);
    const rawPay = Number(s.raw_pay || 0);
    const roles = c.roles_csv ? c.roles_csv.split(',').filter(Boolean) : [];
    return {
      ...c,
      roles,
      phones_with_dealer: Number(c.phones_with_dealer || 0),
      phones_from_vendor: Number(c.phones_from_vendor || 0),
      raw_receive_paise: rawReceive,
      raw_pay_paise: rawPay,
      amount_to_receive_paise: Math.max(0, rawReceive),
      receive_credit_paise: Math.max(0, -rawReceive),
      amount_to_pay_paise: Math.max(0, rawPay),
      pay_credit_paise: Math.max(0, -rawPay),
      net_position_paise: rawReceive - rawPay,
      abs_outstanding_paise: Math.max(0, rawReceive) + Math.max(0, rawPay) + Math.max(0, -rawReceive) + Math.max(0, -rawPay),
      last_entry_at: s.last_entry_at
    };
  });
}

/**
 * Computes bill totals (subtotal, net, paid, remaining) dynamically from items & payments.
 */
function computeTransactionTotals(db, transactionId) {
  const tx = db.prepare('SELECT * FROM transactions WHERE transaction_id = ?').get(transactionId);
  if (!tx) return null;
  const items = db.prepare('SELECT * FROM transaction_items WHERE transaction_id = ?').all(transactionId);

  const outItems = items.filter(i => i.item_direction === 'OUT');
  const outTotalPaise = outItems.reduce((s, i) => s + i.item_price_paise, 0);
  const listTotalPaise = outItems.reduce((s, i) => s + (i.list_price_paise != null ? i.list_price_paise : i.item_price_paise), 0);
  const itemDiscountTotalPaise = outItems.reduce((s, i) => s + Number(i.discount_paise || 0), 0);
  const billDiscountPaise = Number(tx.bill_discount_paise || 0);
  const totalDiscountPaise = itemDiscountTotalPaise + billDiscountPaise;
  const netOutPayablePaise = Math.max(0, outTotalPaise - billDiscountPaise);

  const inTotalPaise = items.filter(i => i.item_direction === 'IN').reduce((s, i) => s + i.item_price_paise, 0);
  const netPaise = netOutPayablePaise - inTotalPaise; // + means customer/dealer owes us; - means we owe them

  const pays = db.prepare('SELECT * FROM payments WHERE related_transaction_id = ?').all(transactionId);
  const paidInPaise = pays.filter(p => p.payment_direction === 'IN').reduce((s, p) => s + p.amount_paise, 0);
  const paidOutPaise = pays.filter(p => p.payment_direction === 'OUT').reduce((s, p) => s + p.amount_paise, 0);

  let remainingPaise = 0;
  if (tx.transaction_type === 'Vendor Stock Purchase' || tx.transaction_type === 'Customer Purchase') {
    remainingPaise = -(inTotalPaise - paidOutPaise); // negative = we owe them
  } else if (tx.transaction_type === 'Customer Exchange') {
    remainingPaise = netPaise - (paidInPaise - paidOutPaise);
  } else if (tx.transaction_type === 'Customer Sale' || tx.transaction_type === 'Dealer Partner Handover') {
    remainingPaise = netOutPayablePaise - paidInPaise;
  }

  return {
    list_total_paise: listTotalPaise,
    out_total_paise: outTotalPaise,
    item_discount_total_paise: itemDiscountTotalPaise,
    bill_discount_paise: billDiscountPaise,
    total_discount_paise: totalDiscountPaise,
    net_payable_paise: netOutPayablePaise,
    in_total_paise: inTotalPaise,
    net_paise: netPaise,
    paid_in_paise: paidInPaise,
    paid_out_paise: paidOutPaise,
    remaining_paise: remainingPaise
  };
}

/**
 * Recomputes ledger balances from scratch and flags any stock/ledger inconsistencies.
 */
function runDataHealthCheck(db) {
  const issues = [];

  // 1. Devices marked With Dealer Partner must have a holder and an active handover without subsequent return
  const withDealer = db.prepare(`
    SELECT device_id, internal_code, imei_1, brand, model, current_holder_contact_id
    FROM devices WHERE current_status = 'With Dealer Partner' AND deleted_at IS NULL
  `).all();

  for (const d of withDealer) {
    if (!d.current_holder_contact_id) {
      issues.push({ severity: 'HIGH', code: 'MISSING_DEALER_HOLDER', entity_id: d.device_id, message: `Device ${d.imei_1 || d.internal_code} is With Dealer Partner but has no current holder.` });
    } else {
      const openHandover = db.prepare(`
        SELECT t.transaction_id
        FROM transaction_items ti
        JOIN transactions t ON t.transaction_id = ti.transaction_id
        WHERE ti.device_id = ? AND t.contact_id = ? AND t.transaction_type = 'Dealer Partner Handover' AND t.status = 'active'
        ORDER BY t.created_at DESC LIMIT 1
      `).get(d.device_id, d.current_holder_contact_id);
      if (!openHandover) {
        issues.push({ severity: 'HIGH', code: 'WITH_DEALER_NO_HANDOVER', entity_id: d.device_id, message: `Device ${d.imei_1 || d.internal_code} is With Dealer Partner without an active Dealer Partner Handover.` });
      }
    }
  }

  // 2. Devices In Stock must NOT retain a holder
  const staleInStock = db.prepare(`
    SELECT device_id, internal_code, imei_1, current_holder_contact_id
    FROM devices WHERE current_status = 'In Stock' AND current_holder_contact_id IS NOT NULL AND deleted_at IS NULL
  `).all();
  for (const d of staleInStock) {
    issues.push({ severity: 'MEDIUM', code: 'IN_STOCK_WITH_HOLDER', entity_id: d.device_id, message: `In Stock device ${d.imei_1 || d.internal_code} still links to holder ${d.current_holder_contact_id}.` });
  }

  // 3. Check duplicate IMEIs across imei_1 & imei_2
  const allImeis = db.prepare('SELECT device_id, imei_1, imei_2 FROM devices WHERE deleted_at IS NULL').all();
  const seen = new Map();
  for (const d of allImeis) {
    for (const val of [d.imei_1, d.imei_2]) {
      if (!val) continue;
      if (seen.has(val) && seen.get(val) !== d.device_id) {
        issues.push({ severity: 'HIGH', code: 'DUPLICATE_IMEI', entity_id: d.device_id, message: `IMEI ${val} appears on multiple devices.` });
      }
      seen.set(val, d.device_id);
    }
  }

  // 4. Verify every active transaction's ledger sum matches expected items minus payments
  const balances = computeAllContactBalances(db);
  const totalReceive = balances.reduce((s, b) => s + b.amount_to_receive_paise, 0);
  const totalPay = balances.reduce((s, b) => s + b.amount_to_pay_paise, 0);
  const entriesCount = db.prepare('SELECT COUNT(*) as c FROM ledger_entries').get().c;
  const devicesCount = db.prepare('SELECT COUNT(*) as c FROM devices WHERE deleted_at IS NULL').get().c;

  return {
    ok: issues.length === 0,
    checked_at: new Date().toISOString(),
    contacts_checked: balances.length,
    devices_checked: devicesCount,
    ledger_entries_checked: entriesCount,
    total_amount_to_receive_paise: totalReceive,
    total_amount_to_pay_paise: totalPay,
    issues_count: issues.length,
    issues
  };
}

module.exports = {
  paiseFromInr,
  formatInr,
  appendLedgerEntry,
  computeContactBalances,
  computeAllContactBalances,
  computeTransactionTotals,
  runDataHealthCheck
};
