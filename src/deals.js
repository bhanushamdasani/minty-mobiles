const { genId } = require('../db');
const { normalizeDigits, reverseStr, luhnCheck } = require('./imei');
const {
  paiseFromInr,
  appendLedgerEntry,
  computeContactBalances,
  computeTransactionTotals
} = require('./ledger');

function nextTxRef(db) {
  const prof = db.prepare('SELECT bill_prefix FROM shop_profile WHERE id = 1').get();
  const prefix = (prof && prof.bill_prefix) || 'MM';
  const count = db.prepare('SELECT COUNT(*) as c FROM transactions').get().c + 1;
  return `${prefix}-${new Date().getFullYear()}-${String(count).padStart(4, '0')}`;
}

function nextInternalDeviceCode(db) {
  const count = db.prepare('SELECT COUNT(*) as c FROM devices').get().c + 1;
  return `MM-DEV-${String(count).padStart(4, '0')}`;
}

function ensureContactRole(db, contactId, role) {
  if (!contactId || !role) return;
  db.prepare('INSERT OR IGNORE INTO contact_roles (contact_id, role) VALUES (?, ?)').run(contactId, role);
}

function addDeviceHistory(db, {
  deviceId,
  eventType,
  relatedContactId = null,
  relatedTransactionId = null,
  previousStatus = null,
  newStatus,
  eventDate = null,
  notes = ''
}) {
  db.prepare(`
    INSERT INTO device_history (
      history_id, device_id, event_type, related_contact_id,
      related_transaction_id, previous_status, new_status, event_date, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    genId('hist'),
    deviceId,
    eventType,
    relatedContactId,
    relatedTransactionId,
    previousStatus,
    newStatus,
    eventDate || new Date().toISOString().slice(0, 10),
    String(notes || '').trim()
  );
}

function formatDuplicateDeviceError(db, dev) {
  const holder = dev.current_holder_contact_id
    ? db.prepare('SELECT name FROM contacts WHERE contact_id = ?').get(dev.current_holder_contact_id)
    : null;
  const hName = holder ? holder.name : '';
  if (dev.current_status === 'In Stock') return `IMEI ${dev.imei_1} is already in stock (${dev.brand || ''} ${dev.model || ''}).`.trim();
  if (dev.current_status === 'With Dealer Partner') return `IMEI ${dev.imei_1} is currently With ${hName || 'Dealer Partner'}.`;
  if (dev.current_status === 'Sold') return `IMEI ${dev.imei_1} was Sold to ${hName || 'Customer'} on ${dev.updated_at}.`;
  return `IMEI ${dev.imei_1} already exists with status: ${dev.current_status}.`;
}

/**
 * Registers or relinks an incoming device (Add Stock, Customer Purchase, Exchange In).
 * Preserves permanent device_id if the same physical phone returns after being Sold/Returned to Vendor.
 */
function upsertIncomingDevice(db, item, { sourceType, contactId, transactionId, transactionDate, allowRelinkSold }) {
  const imei1 = item.imei_1 ? normalizeDigits(item.imei_1) : null;
  const imei2 = item.imei_2 ? normalizeDigits(item.imei_2) : null;

  if (imei1 && !luhnCheck(imei1)) {
    throw new Error(`Invalid IMEI 1 (${item.imei_1}). Must be 15 digits with valid Luhn checksum.`);
  }
  if (imei2 && !luhnCheck(imei2)) {
    throw new Error(`Invalid IMEI 2 (${item.imei_2}). Must be 15 digits with valid Luhn checksum.`);
  }
  if (imei1 && imei2 && imei1 === imei2) {
    throw new Error(`IMEI 1 and IMEI 2 cannot be identical (${imei1}).`);
  }

  let existing = null;
  if (imei1) {
    existing = db.prepare('SELECT * FROM devices WHERE (imei_1 = ? OR imei_2 = ?) AND deleted_at IS NULL LIMIT 1').get(imei1, imei1);
  }
  if (!existing && imei2) {
    existing = db.prepare('SELECT * FROM devices WHERE (imei_1 = ? OR imei_2 = ?) AND deleted_at IS NULL LIMIT 1').get(imei2, imei2);
  }

  const pricePaise = item.price_inr !== undefined && item.price_inr !== '' && item.price_inr !== null
    ? paiseFromInr(item.price_inr)
    : null;
  const expectedPaise = item.expected_price_inr !== undefined && item.expected_price_inr !== '' && item.expected_price_inr !== null
    ? paiseFromInr(item.expected_price_inr)
    : null;
  const cond = item.condition || null;

  if (existing) {
    if (!allowRelinkSold || !['Sold', 'Returned to Vendor'].includes(existing.current_status)) {
      throw new Error(formatDuplicateDeviceError(db, existing));
    }

    const prevStatus = existing.current_status;
    db.prepare(`
      UPDATE devices SET
        imei_2 = COALESCE(?, imei_2),
        imei_2_rev = COALESCE(?, imei_2_rev),
        condition = COALESCE(?, condition),
        purchase_cost_paise = COALESCE(?, purchase_cost_paise),
        expected_price_paise = COALESCE(?, expected_price_paise),
        source_type = ?,
        purchase_date = ?,
        current_status = 'In Stock',
        current_holder_contact_id = NULL,
        notes = COALESCE(NULLIF(?, ''), notes),
        updated_at = datetime('now')
      WHERE device_id = ?
    `).run(
      imei2,
      imei2 ? reverseStr(imei2) : null,
      cond,
      pricePaise,
      expectedPaise,
      sourceType,
      transactionDate,
      item.notes || '',
      existing.device_id
    );

    addDeviceHistory(db, {
      deviceId: existing.device_id,
      eventType: sourceType === 'customer' ? 'Customer Trade-In / Purchase' : 'Re-Entered Stock',
      relatedContactId: contactId,
      relatedTransactionId: transactionId,
      previousStatus: prevStatus,
      newStatus: 'In Stock',
      eventDate: transactionDate,
      notes: item.notes || 'Relinked existing permanent device record'
    });

    return { device: db.prepare('SELECT * FROM devices WHERE device_id = ?').get(existing.device_id), pricePaise: pricePaise || 0, relinked: true };
  }

  const deviceId = genId('dev');
  const internalCode = nextInternalDeviceCode(db);
  const brand = item.brand ? String(item.brand).trim() : null;
  const model = item.model ? String(item.model).trim() : null;
  const detailsComplete = (imei1 && brand && model) ? 1 : 0;

  db.prepare(`
    INSERT INTO devices (
      device_id, internal_code, imei_1, imei_2, imei_1_rev, imei_2_rev, imei_last6,
      serial_number, os_type, brand, model, storage, colour, condition, grade,
      battery_health, accessories, lock_status, known_defects, notes,
      purchase_cost_paise, expected_price_paise, source_type, original_vendor_id,
      purchase_date, current_status, current_holder_contact_id, details_complete, shop_location
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'In Stock', NULL, ?, ?)
  `).run(
    deviceId,
    internalCode,
    imei1,
    imei2,
    imei1 ? reverseStr(imei1) : null,
    imei2 ? reverseStr(imei2) : null,
    imei1 ? imei1.slice(-6) : null,
    item.serial_number ? String(item.serial_number).trim() : null,
    item.os_type || null,
    brand,
    model,
    item.storage ? String(item.storage).trim() : null,
    item.colour ? String(item.colour).trim() : null,
    cond,
    item.grade ? String(item.grade).trim() : null,
    item.battery_health ? parseInt(item.battery_health, 10) : null,
    item.accessories ? String(item.accessories).trim() : null,
    item.lock_status ? String(item.lock_status).trim() : null,
    item.known_defects ? String(item.known_defects).trim() : null,
    item.notes ? String(item.notes).trim() : null,
    pricePaise,
    expectedPaise,
    sourceType,
    sourceType === 'vendor' ? contactId : null,
    transactionDate,
    detailsComplete,
    item.shop_location || null
  );

  addDeviceHistory(db, {
    deviceId,
    eventType: sourceType === 'vendor' ? 'Vendor Stock Purchase' : sourceType === 'customer' ? 'Customer Purchase / Trade-In' : 'Added to Stock',
    relatedContactId: contactId,
    relatedTransactionId: transactionId,
    previousStatus: null,
    newStatus: 'In Stock',
    eventDate: transactionDate,
    notes: detailsComplete ? (item.notes || '') : 'Draft added (Details missing — complete later)'
  });

  return { device: db.prepare('SELECT * FROM devices WHERE device_id = ?').get(deviceId), pricePaise: pricePaise || 0, relinked: false };
}

function resolveAvailableDevice(db, item) {
  const key = item.device_id || normalizeDigits(item.imei_1 || item.imei) || item.internal_code;
  const dev = db.prepare(`
    SELECT d.*, c.name AS holder_name
    FROM devices d
    LEFT JOIN contacts c ON d.current_holder_contact_id = c.contact_id
    WHERE (d.device_id = ? OR d.imei_1 = ? OR d.imei_2 = ? OR d.internal_code = ?) AND d.deleted_at IS NULL
    LIMIT 1
  `).get(key, key, key, key);
  if (!dev) throw new Error(`Phone (${key}) not found.`);
  if (dev.current_status !== 'In Stock') {
    const reason = dev.current_status === 'With Dealer Partner'
      ? `currently With Dealer Partner (${dev.holder_name || 'Dealer Partner'})`
      : `status is ${dev.current_status}${dev.holder_name ? ' (' + dev.holder_name + ')' : ''}`;
    throw new Error(`${dev.brand || 'Device'} ${dev.model || ''} (${dev.imei_1 || dev.internal_code}) is not In Stock — ${reason}.`.trim());
  }
  return dev;
}

/**
 * Unified atomic execution engine for ALL 11 New Deal presets.
 */
function executeNewDeal(db, payload) {
  const dealType = String(payload.deal_type || '').trim();
  const idemKey = String(payload.idempotency_key || genId('deal'));

  const existingTx = db.prepare('SELECT * FROM transactions WHERE idempotency_key = ?').get(idemKey);
  if (existingTx) {
    return {
      duplicate: true,
      transaction: existingTx,
      totals: computeTransactionTotals(db, existingTx.transaction_id),
      balances: existingTx.contact_id ? computeContactBalances(db, existingTx.contact_id) : null
    };
  }

  return db.transaction(() => {
    const txDate = String(payload.transaction_date || new Date().toISOString().slice(0, 10));
    const notes = String(payload.notes || '').trim();
    const phonesOut = Array.isArray(payload.phones_out) ? payload.phones_out : [];
    const phonesIn = Array.isArray(payload.phones_in) ? payload.phones_in : [];
    const moneyPaise = paiseFromInr(payload.money_amount_inr || 0);
    const billDiscountPaise = Math.max(0, paiseFromInr(payload.bill_discount_inr || 0));
    const billDiscountReason = String(payload.bill_discount_reason || '').trim();
    const givenInMode = String(payload.given_in_mode || '').toUpperCase() === 'STAFF' ? 'STAFF' : 'OWNER';
    const paymentMode = ['Cash', 'UPI', 'Bank', 'Other'].includes(payload.payment_mode) ? payload.payment_mode : 'Cash';
    const paymentRef = String(payload.reference_number || '').trim();

    const resolveOutPricing = (dev, it) => {
      const defaultPrice = dev.expected_price_paise != null ? dev.expected_price_paise : (dev.last_sale_price_paise || 0);
      const hasFinal = it.price_inr !== undefined && it.price_inr !== '' && it.price_inr !== null;
      const finalPaise = hasFinal ? paiseFromInr(it.price_inr) : defaultPrice;
      const hasList = it.list_price_inr !== undefined && it.list_price_inr !== '' && it.list_price_inr !== null;
      const listPaise = hasList ? paiseFromInr(it.list_price_inr) : (defaultPrice > 0 ? defaultPrice : finalPaise);
      const effectiveList = Math.max(listPaise, finalPaise);
      const discountPaise = Math.max(0, effectiveList - finalPaise);
      const discountReason = String(it.discount_reason || '').trim();
      return { listPaise: effectiveList, pricePaise: finalPaise, discountPaise, discountReason };
    };

    const logDiscountAuditIfAny = (txIdArg, resolvedOutItems) => {
      const listSum = resolvedOutItems.reduce((s, r) => s + r.listPaise, 0);
      const itemDiscSum = resolvedOutItems.reduce((s, r) => s + r.discountPaise, 0);
      const totalDisc = itemDiscSum + billDiscountPaise;
      if (totalDisc <= 0) return;
      const prof = db.prepare('SELECT discount_alert_percent FROM shop_profile WHERE id = 1').get();
      const alertPct = Number((prof && prof.discount_alert_percent) || 0);
      const discPct = listSum > 0 ? Math.round((totalDisc / listSum) * 10000) / 100 : 0;
      const exceeded = alertPct > 0 && discPct > alertPct;
      db.prepare(`
        INSERT INTO audit_log (id, actor, action, entity_type, entity_id, details_json)
        VALUES (?, ?, 'DISCOUNT_GIVEN', 'transaction', ?, ?)
      `).run(
        genId('aud'),
        givenInMode === 'STAFF' ? 'staff' : 'owner',
        txIdArg,
        JSON.stringify({
          given_in_mode: givenInMode,
          list_total_paise: listSum,
          item_discount_paise: itemDiscSum,
          bill_discount_paise: billDiscountPaise,
          total_discount_paise: totalDisc,
          discount_percent: discPct,
          alert_threshold_percent: alertPct,
          exceeded_threshold: exceeded,
          bill_discount_reason: billDiscountReason
        })
      );
    };

    let contactId = payload.contact_id || null;
    if (!contactId && payload.new_contact && payload.new_contact.name) {
      const nc = payload.new_contact;
      const cleanPhone = String(nc.phone_number || '').replace(/[^\d+]/g, '').trim();
      const dup = cleanPhone ? db.prepare('SELECT contact_id FROM contacts WHERE phone_number = ? AND deleted_at IS NULL AND is_system = 0').get(cleanPhone) : null;
      if (dup) {
        contactId = dup.contact_id;
      } else {
        contactId = genId('cnt');
        db.prepare(`
          INSERT INTO contacts (contact_id, name, phone_number, city, address, notes)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(contactId, String(nc.name).trim(), cleanPhone, String(nc.city || '').trim(), String(nc.address || '').trim(), String(nc.notes || '').trim());
      }
    }

    const contact = contactId ? db.prepare('SELECT * FROM contacts WHERE contact_id = ? AND deleted_at IS NULL').get(contactId) : null;
    if (contactId && !contact) throw new Error('Selected contact not found.');

    const txId = genId('tx');
    const txRef = nextTxRef(db);
    let txType;
    let linkedTxId = payload.linked_transaction_id || null;

    // Helper to record transaction header
    const insertTxHeader = (resolvedType, resolvedContactId = contactId, resolvedLinkedId = linkedTxId) => {
      db.prepare(`
        INSERT INTO transactions (
          transaction_id, transaction_reference, transaction_type, contact_id,
          transaction_date, linked_transaction_id, status, notes, idempotency_key,
          bill_discount_paise, bill_discount_reason, given_in_mode
        ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
      `).run(
        txId, txRef, resolvedType, resolvedContactId, txDate, resolvedLinkedId,
        notes, idemKey, billDiscountPaise, billDiscountReason, givenInMode
      );
    };

    const insertPaymentAndLedger = (dir, amtPaise, accountType, txLinkId) => {
      if (amtPaise <= 0) return null;
      if (!contactId) throw new Error('Select a Contact before recording money paid or received.');
      const payId = genId('pay');
      db.prepare(`
        INSERT INTO payments (
          payment_id, contact_id, payment_direction, amount_paise, payment_mode,
          payment_date, reference_number, related_transaction_id, notes, idempotency_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(payId, contactId, dir, amtPaise, paymentMode, txDate, paymentRef, txLinkId, notes, `${idemKey}:pay`);

      // Payment reduces positive balance (or settles negative credit on Refund OUT against Amount to Receive)
      const signedDelta = (accountType === 'Amount to Receive' && dir === 'OUT')
        ? amtPaise
        : (accountType === 'Amount to Pay' && dir === 'IN')
          ? amtPaise
          : -amtPaise;

      appendLedgerEntry(db, {
        contactId,
        accountType,
        sourceTransactionId: txLinkId,
        sourcePaymentId: payId,
        amountPaise: signedDelta,
        entryType: 'Payment',
        reason: notes || `${dir === 'IN' ? 'Payment Received' : 'Payment Made'} (${paymentMode})`,
        entryDate: txDate
      });
      return payId;
    };

    if (dealType === 'Add Stock (Vendor)' || dealType === 'Vendor Stock Purchase') {
      txType = 'Vendor Stock Purchase';
      if (phonesIn.length === 0) throw new Error('Add at least one phone to stock.');
      if (moneyPaise > 0 && !contactId) throw new Error('Select a Vendor to record payment made.');
      if (contactId) ensureContactRole(db, contactId, 'Vendor');
      insertTxHeader(txType);

      let totalCostPaise = 0;
      for (const item of phonesIn) {
        const { device, pricePaise } = upsertIncomingDevice(db, item, {
          sourceType: contactId ? 'vendor' : 'other',
          contactId,
          transactionId: txId,
          transactionDate: txDate,
          allowRelinkSold: false
        });
        totalCostPaise += pricePaise;
        db.prepare(`
          INSERT INTO transaction_items (item_id, transaction_id, device_id, item_direction, item_purpose, item_price_paise, condition_at_transaction, notes)
          VALUES (?, ?, ?, 'IN', 'purchase', ?, ?, ?)
        `).run(genId('itm'), txId, device.device_id, pricePaise, item.condition || null, item.notes || '');
      }

      const skipVendorLedger = Boolean(payload.skip_vendor_ledger);
      if (contactId && totalCostPaise > 0 && !skipVendorLedger) {
        appendLedgerEntry(db, {
          contactId,
          accountType: 'Amount to Pay',
          sourceTransactionId: txId,
          amountPaise: totalCostPaise,
          entryType: 'Charge',
          reason: `Stock purchase (${txRef})`,
          entryDate: txDate
        });
      }
      if (moneyPaise > 0 && !skipVendorLedger) {
        insertPaymentAndLedger('OUT', moneyPaise, 'Amount to Pay', txId);
      }
    } else if (dealType === 'Buy from Customer' || dealType === 'Customer Purchase') {
      txType = 'Customer Purchase';
      if (!contactId) throw new Error('Select or create a Customer.');
      if (phonesIn.length === 0) throw new Error('Add at least one phone bought from the Customer.');
      ensureContactRole(db, contactId, 'Customer');
      insertTxHeader(txType);

      let totalInPaise = 0;
      for (const item of phonesIn) {
        const { device, pricePaise } = upsertIncomingDevice(db, item, {
          sourceType: 'customer',
          contactId,
          transactionId: txId,
          transactionDate: txDate,
          allowRelinkSold: true
        });
        totalInPaise += pricePaise;
        db.prepare(`
          INSERT INTO transaction_items (item_id, transaction_id, device_id, item_direction, item_purpose, item_price_paise, condition_at_transaction, notes)
          VALUES (?, ?, ?, 'IN', 'purchase', ?, ?, ?)
        `).run(genId('itm'), txId, device.device_id, pricePaise, item.condition || null, item.notes || '');
      }

      if (contactId === 'cnt_walkin' && totalInPaise !== moneyPaise) {
        throw new Error('Walk-in Customer must be paid in full on the spot. Select or create a named Customer for pending balance.');
      }

      if (totalInPaise > 0) {
        appendLedgerEntry(db, {
          contactId,
          accountType: 'Amount to Pay',
          sourceTransactionId: txId,
          amountPaise: totalInPaise,
          entryType: 'Charge',
          reason: `Customer purchase (${txRef})`,
          entryDate: txDate
        });
      }
      if (moneyPaise > 0) {
        insertPaymentAndLedger('OUT', moneyPaise, 'Amount to Pay', txId);
      }
    } else if (dealType === 'Customer Bill' || dealType === 'Customer Sale') {
      txType = 'Customer Sale';
      if (!contactId) contactId = 'cnt_walkin';
      if (phonesOut.length === 0) throw new Error('Select at least one In Stock phone to sell.');
      ensureContactRole(db, contactId, 'Customer');

      const resolvedOut = phonesOut.map(it => {
        const dev = resolveAvailableDevice(db, it);
        const pricing = resolveOutPricing(dev, it);
        return { dev, ...pricing, item: it };
      });
      const totalOutPaise = resolvedOut.reduce((s, r) => s + r.pricePaise, 0);
      const netPayablePaise = Math.max(0, totalOutPaise - billDiscountPaise);

      if (contactId === 'cnt_walkin' && netPayablePaise !== moneyPaise) {
        throw new Error('Walk-in Customer must pay in full on the spot. Select or create a named Customer with phone number for pending balance.');
      }

      insertTxHeader(txType, contactId);
      for (const { dev, listPaise, pricePaise, discountPaise, discountReason, item } of resolvedOut) {
        db.prepare(`
          UPDATE devices SET current_status = 'Sold', current_holder_contact_id = ?, last_sale_price_paise = ?, updated_at = datetime('now')
          WHERE device_id = ?
        `).run(contactId, pricePaise, dev.device_id);

        db.prepare(`
          INSERT INTO transaction_items (
            item_id, transaction_id, device_id, item_direction, item_purpose,
            item_price_paise, list_price_paise, discount_paise, discount_reason,
            condition_at_transaction, notes
          ) VALUES (?, ?, ?, 'OUT', 'sale', ?, ?, ?, ?, ?, ?)
        `).run(genId('itm'), txId, dev.device_id, pricePaise, listPaise, discountPaise, discountReason, dev.condition, item.notes || '');

        addDeviceHistory(db, {
          deviceId: dev.device_id,
          eventType: 'Customer Sale',
          relatedContactId: contactId,
          relatedTransactionId: txId,
          previousStatus: dev.current_status,
          newStatus: 'Sold',
          eventDate: txDate,
          notes: discountPaise > 0
            ? `Sold for ₹${(pricePaise / 100).toLocaleString('en-IN')} (List ₹${(listPaise / 100).toLocaleString('en-IN')}, Disc ₹${(discountPaise / 100).toLocaleString('en-IN')})`
            : `Sold for ₹${(pricePaise / 100).toLocaleString('en-IN')}`
        });
      }

      logDiscountAuditIfAny(txId, resolvedOut);

      if (netPayablePaise > 0) {
        appendLedgerEntry(db, {
          contactId,
          accountType: 'Amount to Receive',
          sourceTransactionId: txId,
          amountPaise: netPayablePaise,
          entryType: 'Charge',
          reason: `Customer bill (${txRef})`,
          entryDate: txDate
        });
      }
      if (moneyPaise > 0) {
        insertPaymentAndLedger('IN', moneyPaise, 'Amount to Receive', txId);
      }
    } else if (dealType === 'Exchange' || dealType === 'Customer Exchange') {
      txType = 'Customer Exchange';
      if (!contactId) contactId = 'cnt_walkin';
      if (phonesOut.length === 0 || phonesIn.length === 0) {
        throw new Error('Exchange requires at least one Phone Out and one Phone In on the same bill.');
      }
      ensureContactRole(db, contactId, 'Customer');

      const resolvedOut = phonesOut.map(it => {
        const dev = resolveAvailableDevice(db, it);
        const pricing = resolveOutPricing(dev, it);
        return { dev, ...pricing, item: it };
      });
      const outTotalPaise = resolvedOut.reduce((s, r) => s + r.pricePaise, 0);
      const netOutPayablePaise = Math.max(0, outTotalPaise - billDiscountPaise);
      const inTotalPaise = phonesIn.reduce((s, it) => s + paiseFromInr(it.price_inr || 0), 0);
      const netPaise = netOutPayablePaise - inTotalPaise; // + customer owes us; - we owe customer
      const moneyDir = payload.money_direction || (netPaise >= 0 ? 'IN' : 'OUT');

      const remaining = netPaise >= 0
        ? (moneyDir === 'IN' ? netPaise - moneyPaise : netPaise + moneyPaise)
        : (moneyDir === 'OUT' ? Math.abs(netPaise) - moneyPaise : Math.abs(netPaise) + moneyPaise);

      if (contactId === 'cnt_walkin' && remaining !== 0) {
        throw new Error('Walk-in Customer must settle Exchange balance in full on the spot.');
      }

      insertTxHeader(txType, contactId);

      // Process Phones Out
      for (const { dev, listPaise, pricePaise, discountPaise, discountReason, item } of resolvedOut) {
        db.prepare(`
          UPDATE devices SET current_status = 'Sold', current_holder_contact_id = ?, last_sale_price_paise = ?, updated_at = datetime('now')
          WHERE device_id = ?
        `).run(contactId, pricePaise, dev.device_id);
        db.prepare(`
          INSERT INTO transaction_items (
            item_id, transaction_id, device_id, item_direction, item_purpose,
            item_price_paise, list_price_paise, discount_paise, discount_reason,
            condition_at_transaction, notes
          ) VALUES (?, ?, ?, 'OUT', 'sale', ?, ?, ?, ?, ?, ?)
        `).run(genId('itm'), txId, dev.device_id, pricePaise, listPaise, discountPaise, discountReason, dev.condition, item.notes || '');
        addDeviceHistory(db, {
          deviceId: dev.device_id,
          eventType: 'Customer Exchange (Out)',
          relatedContactId: contactId,
          relatedTransactionId: txId,
          previousStatus: dev.current_status,
          newStatus: 'Sold',
          eventDate: txDate,
          notes: `Exchange sale on ${txRef}`
        });
      }

      logDiscountAuditIfAny(txId, resolvedOut);

      // Process Phones In
      for (const item of phonesIn) {
        const { device, pricePaise } = upsertIncomingDevice(db, item, {
          sourceType: 'customer',
          contactId,
          transactionId: txId,
          transactionDate: txDate,
          allowRelinkSold: true
        });
        db.prepare(`
          INSERT INTO transaction_items (item_id, transaction_id, device_id, item_direction, item_purpose, item_price_paise, condition_at_transaction, notes)
          VALUES (?, ?, ?, 'IN', 'purchase', ?, ?, ?)
        `).run(genId('itm'), txId, device.device_id, pricePaise, item.condition || null, item.notes || '');
      }

      if (netPaise > 0) {
        appendLedgerEntry(db, {
          contactId,
          accountType: 'Amount to Receive',
          sourceTransactionId: txId,
          amountPaise: netPaise,
          entryType: 'Charge',
          reason: `Exchange net receivable (${txRef})`,
          entryDate: txDate
        });
        if (moneyPaise > 0) insertPaymentAndLedger(moneyDir, moneyPaise, 'Amount to Receive', txId);
      } else if (netPaise < 0) {
        appendLedgerEntry(db, {
          contactId,
          accountType: 'Amount to Pay',
          sourceTransactionId: txId,
          amountPaise: Math.abs(netPaise),
          entryType: 'Charge',
          reason: `Exchange net payable to customer (${txRef})`,
          entryDate: txDate
        });
        if (moneyPaise > 0) insertPaymentAndLedger(moneyDir, moneyPaise, 'Amount to Pay', txId);
      }
    } else if (dealType === 'Give to Dealer Partner' || dealType === 'Dealer Partner Handover' || dealType === 'Dealer Handover') {
      txType = 'Dealer Partner Handover';
      if (!contactId || contactId === 'cnt_walkin') throw new Error('Select a Dealer Partner.');
      if (phonesOut.length === 0) throw new Error('Select at least one In Stock phone to give.');
      ensureContactRole(db, contactId, 'Dealer Partner');

      const resolvedOut = phonesOut.map(it => {
        const dev = resolveAvailableDevice(db, it);
        const pricing = resolveOutPricing(dev, it);
        return { dev, ...pricing, item: it };
      });
      const totalOutPaise = Math.max(0, resolvedOut.reduce((s, r) => s + r.pricePaise, 0) - billDiscountPaise);

      insertTxHeader(txType);
      for (const { dev, listPaise, pricePaise, discountPaise, discountReason, item } of resolvedOut) {
        db.prepare(`
          UPDATE devices SET current_status = 'With Dealer Partner', current_holder_contact_id = ?, last_sale_price_paise = ?, updated_at = datetime('now')
          WHERE device_id = ?
        `).run(contactId, pricePaise, dev.device_id);
        db.prepare(`
          INSERT INTO transaction_items (
            item_id, transaction_id, device_id, item_direction, item_purpose,
            item_price_paise, list_price_paise, discount_paise, discount_reason,
            condition_at_transaction, notes
          ) VALUES (?, ?, ?, 'OUT', 'handover', ?, ?, ?, ?, ?, ?)
        `).run(genId('itm'), txId, dev.device_id, pricePaise, listPaise, discountPaise, discountReason, dev.condition, item.notes || '');
        addDeviceHistory(db, {
          deviceId: dev.device_id,
          eventType: 'Dealer Partner Handover',
          relatedContactId: contactId,
          relatedTransactionId: txId,
          previousStatus: dev.current_status,
          newStatus: 'With Dealer Partner',
          eventDate: txDate,
          notes: `Given to ${contact.name} at ₹${(pricePaise / 100).toLocaleString('en-IN')}`
        });
      }

      logDiscountAuditIfAny(txId, resolvedOut);

      if (totalOutPaise > 0) {
        appendLedgerEntry(db, {
          contactId,
          accountType: 'Amount to Receive',
          sourceTransactionId: txId,
          amountPaise: totalOutPaise,
          entryType: 'Charge',
          reason: `Dealer Partner handover (${txRef})`,
          entryDate: txDate
        });
      }
      if (moneyPaise > 0) {
        insertPaymentAndLedger('IN', moneyPaise, 'Amount to Receive', txId);
      }
    } else if (dealType === 'Dealer Partner Confirms Sale' || dealType === 'Dealer Confirms Sale' || dealType === 'Dealer Sale Confirmation') {
      txType = 'Dealer Partner Confirms Sale';
      if (!contactId || contactId === 'cnt_walkin') throw new Error('Select the Dealer Partner confirming the sale.');
      const targetItems = phonesOut.length > 0 ? phonesOut : phonesIn;
      if (targetItems.length === 0) throw new Error('Select at least one phone currently With Dealer Partner.');

      const resolved = targetItems.map(it => {
        const key = it.device_id || normalizeDigits(it.imei_1 || it.imei) || it.internal_code;
        const dev = db.prepare('SELECT * FROM devices WHERE (device_id = ? OR imei_1 = ? OR imei_2 = ? OR internal_code = ?) AND deleted_at IS NULL').get(key, key, key, key);
        if (!dev) throw new Error(`Phone ${key} not found.`);
        if (dev.current_status !== 'With Dealer Partner' || dev.current_holder_contact_id !== contactId) {
          throw new Error(`${dev.brand || 'Phone'} (${dev.imei_1 || dev.internal_code}) is not currently With ${contact.name}.`);
        }
        const handoverItem = db.prepare(`
          SELECT ti.*, t.transaction_id AS handover_tx_id
          FROM transaction_items ti
          JOIN transactions t ON t.transaction_id = ti.transaction_id
          WHERE ti.device_id = ? AND t.contact_id = ? AND t.transaction_type = 'Dealer Partner Handover' AND t.status = 'active'
          ORDER BY t.created_at DESC LIMIT 1
        `).get(dev.device_id, contactId);
        return { dev, handoverItem, item: it };
      });

      linkedTxId = resolved[0].handoverItem ? resolved[0].handoverItem.handover_tx_id : null;
      insertTxHeader(txType, contactId, linkedTxId);

      // IMPORTANT: Keep current_holder_contact_id = contactId so UI shows "Sold (via <Dealer Partner>)" and DO NOT add duplicate receivable!
      for (const { dev, handoverItem, item } of resolved) {
        const agreedPaise = handoverItem ? handoverItem.item_price_paise : (dev.last_sale_price_paise || 0);
        const adjustedPaise = item.price_inr !== undefined && item.price_inr !== '' ? paiseFromInr(item.price_inr) : agreedPaise;

        db.prepare("UPDATE devices SET current_status = 'Sold', last_sale_price_paise = ?, updated_at = datetime('now') WHERE device_id = ?").run(adjustedPaise, dev.device_id);
        db.prepare(`
          INSERT INTO transaction_items (item_id, transaction_id, device_id, item_direction, item_purpose, item_price_paise, notes)
          VALUES (?, ?, ?, 'OUT', 'sale_confirmation', ?, ?)
        `).run(genId('itm'), txId, dev.device_id, adjustedPaise, item.notes || '');

        if (adjustedPaise !== agreedPaise) {
          const diff = adjustedPaise - agreedPaise;
          appendLedgerEntry(db, {
            contactId,
            accountType: 'Amount to Receive',
            sourceTransactionId: txId,
            amountPaise: diff,
            entryType: 'Adjustment',
            reason: item.notes || `Sale price adjustment from ₹${agreedPaise / 100} to ₹${adjustedPaise / 100}`,
            entryDate: txDate
          });
        }

        addDeviceHistory(db, {
          deviceId: dev.device_id,
          eventType: 'Dealer Partner Confirms Sale',
          relatedContactId: contactId,
          relatedTransactionId: txId,
          previousStatus: 'With Dealer Partner',
          newStatus: 'Sold',
          eventDate: txDate,
          notes: `Sold via ${contact.name} (original handover amount preserved)`
        });
      }
    } else if (dealType === 'Dealer Partner Returns' || dealType === 'Dealer Partner Return' || dealType === 'Dealer Returns' || dealType === 'Dealer Return') {
      txType = 'Dealer Partner Return';
      if (phonesIn.length === 0) throw new Error('Scan or select at least one phone being returned.');

      const resolved = phonesIn.map(it => {
        const key = it.device_id || normalizeDigits(it.imei_1 || it.imei) || it.internal_code;
        const dev = db.prepare('SELECT * FROM devices WHERE (device_id = ? OR imei_1 = ? OR imei_2 = ? OR internal_code = ?) AND deleted_at IS NULL').get(key, key, key, key);
        if (!dev) throw new Error(`Phone ${key} not found.`);
        const dealerId = contactId || dev.current_holder_contact_id;
        if (!dealerId) throw new Error('Select the Dealer Partner returning this phone.');
        if (!['With Dealer Partner', 'Sold'].includes(dev.current_status) || dev.current_holder_contact_id !== dealerId) {
          throw new Error(`${dev.brand || 'Phone'} (${dev.imei_1 || dev.internal_code}) is not currently held/sold via this Dealer Partner.`);
        }
        const handoverItem = db.prepare(`
          SELECT ti.*, t.transaction_id AS handover_tx_id, t.transaction_reference AS handover_ref
          FROM transaction_items ti
          JOIN transactions t ON t.transaction_id = ti.transaction_id
          WHERE ti.device_id = ? AND t.contact_id = ? AND t.transaction_type = 'Dealer Partner Handover' AND t.status = 'active'
          ORDER BY t.created_at DESC LIMIT 1
        `).get(dev.device_id, dealerId);
        if (!handoverItem) throw new Error(`No active Dealer Partner Handover found for ${dev.imei_1 || dev.internal_code}.`);
        const nextStatus = it.condition === 'Faulty' || it.return_status === 'Defective' ? 'Defective' : 'In Stock';
        return { dev, dealerId, handoverItem, nextStatus, item: it };
      });

      contactId = resolved[0].dealerId;
      linkedTxId = resolved[0].handoverItem.handover_tx_id;
      insertTxHeader(txType, contactId, linkedTxId);

      const dealerContact = db.prepare('SELECT name FROM contacts WHERE contact_id = ?').get(contactId);
      const dealerName = dealerContact ? dealerContact.name : 'Dealer Partner';
      let totalCreditPaise = 0;
      for (const { dev, handoverItem, nextStatus, item } of resolved) {
        const creditPaise = handoverItem.item_price_paise;
        totalCreditPaise += creditPaise;

        db.prepare(`
          UPDATE devices SET current_status = ?, current_holder_contact_id = NULL, condition = COALESCE(?, condition), updated_at = datetime('now')
          WHERE device_id = ?
        `).run(nextStatus, item.condition || null, dev.device_id);

        db.prepare(`
          INSERT INTO transaction_items (item_id, transaction_id, device_id, item_direction, item_purpose, item_price_paise, condition_at_transaction, notes)
          VALUES (?, ?, ?, 'IN', 'return', ?, ?, ?)
        `).run(genId('itm'), txId, dev.device_id, creditPaise, item.condition || nextStatus, item.notes || '');

        addDeviceHistory(db, {
          deviceId: dev.device_id,
          eventType: dev.current_status === 'Sold' ? 'Dealer Partner Return (After Sale)' : 'Dealer Partner Return',
          relatedContactId: contactId,
          relatedTransactionId: txId,
          previousStatus: dev.current_status,
          newStatus: nextStatus,
          eventDate: txDate,
          notes: dev.current_status === 'Sold'
            ? `Returned after sale from ${dealerName} (reversed ₹${(creditPaise / 100).toLocaleString('en-IN')})`
            : `Given to ${dealerName}, returned unsold (reversed ₹${(creditPaise / 100).toLocaleString('en-IN')})`
        });
      }

      if (totalCreditPaise > 0) {
        appendLedgerEntry(db, {
          contactId,
          accountType: 'Amount to Receive',
          sourceTransactionId: txId,
          amountPaise: -totalCreditPaise,
          entryType: 'Return Credit',
          reason: `Dealer Partner return (${txRef})`,
          entryDate: txDate
        });
      }
    } else if (dealType === 'Customer Return') {
      txType = 'Customer Return';
      if (phonesIn.length === 0) throw new Error('Scan or select the phone being returned by the Customer.');

      const resolved = phonesIn.map(it => {
        const key = it.device_id || normalizeDigits(it.imei_1 || it.imei) || it.internal_code;
        const dev = db.prepare('SELECT * FROM devices WHERE (device_id = ? OR imei_1 = ? OR imei_2 = ? OR internal_code = ?) AND deleted_at IS NULL').get(key, key, key, key);
        if (!dev) throw new Error(`Phone ${key} not found.`);
        if (dev.current_status !== 'Sold') throw new Error(`Customer Return only applies to Sold phones (current status: ${dev.current_status}).`);
        const custId = contactId || dev.current_holder_contact_id;
        if (!custId) throw new Error('Select the Customer returning this phone.');
        const saleItem = db.prepare(`
          SELECT ti.*, t.transaction_id AS sale_tx_id, t.transaction_reference AS sale_ref
          FROM transaction_items ti
          JOIN transactions t ON t.transaction_id = ti.transaction_id
          WHERE ti.device_id = ? AND ti.item_direction = 'OUT' AND t.transaction_type IN ('Customer Sale', 'Customer Exchange') AND t.status = 'active'
          ORDER BY t.created_at DESC LIMIT 1
        `).get(dev.device_id);
        if (!saleItem) throw new Error(`No original Customer Sale found for ${dev.imei_1 || dev.internal_code}.`);
        const nextStatus = it.condition === 'Faulty' || it.return_status === 'Defective' ? 'Defective' : 'In Stock';
        return { dev, custId, saleItem, nextStatus, item: it };
      });

      contactId = resolved[0].custId;
      linkedTxId = resolved[0].saleItem.sale_tx_id;
      insertTxHeader(txType, contactId, linkedTxId);

      let totalCreditPaise = 0;
      for (const { dev, saleItem, nextStatus, item } of resolved) {
        const creditPaise = saleItem.item_price_paise;
        totalCreditPaise += creditPaise;

        db.prepare(`
          UPDATE devices SET current_status = ?, current_holder_contact_id = NULL, condition = COALESCE(?, condition), updated_at = datetime('now')
          WHERE device_id = ?
        `).run(nextStatus, item.condition || null, dev.device_id);

        db.prepare(`
          INSERT INTO transaction_items (item_id, transaction_id, device_id, item_direction, item_purpose, item_price_paise, condition_at_transaction, notes)
          VALUES (?, ?, ?, 'IN', 'return', ?, ?, ?)
        `).run(genId('itm'), txId, dev.device_id, creditPaise, item.condition || nextStatus, item.notes || '');

        addDeviceHistory(db, {
          deviceId: dev.device_id,
          eventType: 'Customer Return',
          relatedContactId: contactId,
          relatedTransactionId: txId,
          previousStatus: 'Sold',
          newStatus: nextStatus,
          eventDate: txDate,
          notes: `Returned against ${saleItem.sale_ref}`
        });
      }

      if (totalCreditPaise > 0) {
        appendLedgerEntry(db, {
          contactId,
          accountType: 'Amount to Receive',
          sourceTransactionId: txId,
          amountPaise: -totalCreditPaise,
          entryType: 'Return Credit',
          reason: `Customer return (${txRef})`,
          entryDate: txDate
        });
      }
      if (moneyPaise > 0) {
        // Immediate refund paid out settles the resulting credit on Amount to Receive
        insertPaymentAndLedger('OUT', moneyPaise, 'Amount to Receive', txId);
      }
    } else if (dealType === 'Return to Vendor' || dealType === 'Vendor Return') {
      txType = 'Vendor Return';
      if (phonesOut.length === 0) throw new Error('Scan or select at least one phone to return to Vendor.');

      const resolved = phonesOut.map(it => {
        const key = it.device_id || normalizeDigits(it.imei_1 || it.imei) || it.internal_code;
        const dev = db.prepare('SELECT * FROM devices WHERE (device_id = ? OR imei_1 = ? OR imei_2 = ? OR internal_code = ?) AND deleted_at IS NULL').get(key, key, key, key);
        if (!dev) throw new Error(`Phone ${key} not found.`);
        if (!['In Stock', 'Defective'].includes(dev.current_status)) {
          throw new Error(`Cannot return to Vendor while status is ${dev.current_status}.`);
        }
        const vendorId = contactId || dev.original_vendor_id;
        if (!vendorId) throw new Error('No Vendor linked to this phone. Select the Vendor to return to.');
        const purItem = db.prepare(`
          SELECT ti.*, t.transaction_id AS pur_tx_id, t.transaction_reference AS pur_ref
          FROM transaction_items ti
          JOIN transactions t ON t.transaction_id = ti.transaction_id
          WHERE ti.device_id = ? AND t.transaction_type = 'Vendor Stock Purchase' AND t.status = 'active'
          ORDER BY t.created_at DESC LIMIT 1
        `).get(dev.device_id);
        const creditPaise = purItem ? purItem.item_price_paise : (dev.purchase_cost_paise || 0);
        return { dev, vendorId, purItem, creditPaise, item: it };
      });

      contactId = resolved[0].vendorId;
      linkedTxId = resolved[0].purItem ? resolved[0].purItem.pur_tx_id : null;
      ensureContactRole(db, contactId, 'Vendor');
      insertTxHeader(txType, contactId, linkedTxId);

      let totalCreditPaise = 0;
      for (const { dev, purItem, creditPaise, item } of resolved) {
        totalCreditPaise += creditPaise;
        db.prepare(`
          UPDATE devices SET current_status = 'Returned to Vendor', current_holder_contact_id = ?, updated_at = datetime('now')
          WHERE device_id = ?
        `).run(contactId, dev.device_id);
        db.prepare(`
          INSERT INTO transaction_items (item_id, transaction_id, device_id, item_direction, item_purpose, item_price_paise, condition_at_transaction, notes)
          VALUES (?, ?, ?, 'OUT', 'return', ?, ?, ?)
        `).run(genId('itm'), txId, dev.device_id, creditPaise, dev.condition, item.notes || '');
        addDeviceHistory(db, {
          deviceId: dev.device_id,
          eventType: 'Return to Vendor',
          relatedContactId: contactId,
          relatedTransactionId: txId,
          previousStatus: dev.current_status,
          newStatus: 'Returned to Vendor',
          eventDate: txDate,
          notes: purItem ? `Returned against ${purItem.pur_ref}` : 'Returned to Vendor'
        });
      }

      if (totalCreditPaise > 0) {
        appendLedgerEntry(db, {
          contactId,
          accountType: 'Amount to Pay',
          sourceTransactionId: txId,
          amountPaise: -totalCreditPaise,
          entryType: 'Return Credit',
          reason: `Return to Vendor (${txRef})`,
          entryDate: txDate
        });
      }
    } else if (dealType === 'Receive Payment' || dealType === 'Payment Received') {
      txType = 'Payment Received';
      if (!contactId || contactId === 'cnt_walkin') throw new Error('Select a named Contact.');
      if (moneyPaise <= 0) throw new Error('Enter a valid amount greater than zero.');
      const acct = payload.account_type === 'Amount to Pay' ? 'Amount to Pay' : 'Amount to Receive';
      insertTxHeader(txType, contactId, payload.related_transaction_id || null);
      insertPaymentAndLedger('IN', moneyPaise, acct, payload.related_transaction_id || txId);
    } else if (dealType === 'Make Payment' || dealType === 'Payment Made') {
      txType = 'Payment Made';
      if (!contactId || contactId === 'cnt_walkin') throw new Error('Select a named Contact.');
      if (moneyPaise <= 0) throw new Error('Enter a valid amount greater than zero.');
      // If contact has a credit on Amount to Receive (e.g. Dealer Partner return after partial pay), allow refunding against Amount to Receive!
      const bal = computeContactBalances(db, contactId);
      const acct = payload.account_type
        ? payload.account_type
        : (bal.receive_credit_paise > 0 && bal.amount_to_pay_paise === 0 ? 'Amount to Receive' : 'Amount to Pay');
      insertTxHeader(txType, contactId, payload.related_transaction_id || null);
      insertPaymentAndLedger('OUT', moneyPaise, acct, payload.related_transaction_id || txId);
    } else {
      throw new Error(`Unsupported deal type: ${dealType}`);
    }

    db.prepare(`
      INSERT INTO audit_log (id, actor, action, entity_type, entity_id, details_json)
      VALUES (?, 'owner', 'NEW_DEAL', 'transaction', ?, ?)
    `).run(genId('aud'), txId, JSON.stringify({ transaction_type: txType, transaction_reference: txRef, contact_id: contactId }));

    const createdTx = db.prepare('SELECT * FROM transactions WHERE transaction_id = ?').get(txId);
    return {
      duplicate: false,
      transaction: createdTx,
      totals: computeTransactionTotals(db, txId),
      balances: contactId ? computeContactBalances(db, contactId) : null
    };
  })();
}

/**
 * Cancels an active deal atomically with mandatory reason:
 * marks status='cancelled', reverses all ledger entries via Reversal, and restores devices.
 */
function cancelDeal(db, transactionId, reason) {
  const cleanReason = String(reason || '').trim();
  if (!cleanReason) throw new Error('Cancel reason is mandatory.');

  return db.transaction(() => {
    const tx = db.prepare('SELECT * FROM transactions WHERE transaction_id = ?').get(transactionId);
    if (!tx) throw new Error('Deal / transaction not found.');
    if (tx.status === 'cancelled') throw new Error('This deal is already cancelled.');

    // Prevent cancelling if any device in this deal was already modified by a newer active deal
    const items = db.prepare('SELECT * FROM transaction_items WHERE transaction_id = ?').all(transactionId);
    for (const it of items) {
      const newerTx = db.prepare(`
        SELECT t.transaction_reference
        FROM transaction_items ti
        JOIN transactions t ON t.transaction_id = ti.transaction_id
        WHERE ti.device_id = ? AND t.status = 'active' AND t.created_at > ? AND t.transaction_id != ?
        LIMIT 1
      `).get(it.device_id, tx.created_at, transactionId);
      if (newerTx) {
        throw new Error(`Cannot cancel: device is already part of a newer active deal (${newerTx.transaction_reference}). Use Return instead.`);
      }
    }

    // 1. Mark cancelled
    db.prepare("UPDATE transactions SET status = 'cancelled', cancel_reason = ? WHERE transaction_id = ?").run(cleanReason, transactionId);

    // 2. Append Reversal ledger entries for every ledger row created by this deal (or its linked payments)
    const entries = db.prepare(`
      SELECT * FROM ledger_entries
      WHERE source_transaction_id = ?
         OR source_payment_id IN (SELECT payment_id FROM payments WHERE related_transaction_id = ?)
    `).all(transactionId, transactionId);

    for (const e of entries) {
      appendLedgerEntry(db, {
        contactId: e.contact_id,
        accountType: e.account_type,
        sourceTransactionId: transactionId,
        sourcePaymentId: e.source_payment_id,
        amountPaise: -e.amount_paise,
        entryType: 'Reversal',
        reason: `Deal ${tx.transaction_reference} cancelled: ${cleanReason}`
      });
    }

    // 3. Restore device statuses from device_history
    for (const it of items) {
      const hist = db.prepare('SELECT * FROM device_history WHERE device_id = ? AND related_transaction_id = ? ORDER BY created_at DESC LIMIT 1').get(it.device_id, transactionId);
      const dev = db.prepare('SELECT * FROM devices WHERE device_id = ?').get(it.device_id);
      if (hist && hist.previous_status === null) {
        // Device was created by this cancelled deal -> soft-delete if safe
        db.prepare("UPDATE devices SET deleted_at = datetime('now'), updated_at = datetime('now') WHERE device_id = ?").run(it.device_id);
        addDeviceHistory(db, {
          deviceId: it.device_id,
          eventType: 'Deal Cancelled (Removed)',
          relatedContactId: tx.contact_id,
          relatedTransactionId: transactionId,
          previousStatus: dev.current_status,
          newStatus: dev.current_status,
          notes: cleanReason
        });
      } else if (hist && hist.previous_status) {
        // Restore previous holder if previous_status was With Dealer Partner / Sold
        const prevHist = db.prepare('SELECT * FROM device_history WHERE device_id = ? AND related_transaction_id != ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(it.device_id, transactionId);
        const restoredHolder = ['With Dealer Partner', 'Sold', 'Returned to Vendor'].includes(hist.previous_status) && prevHist
          ? prevHist.related_contact_id
          : null;
        db.prepare("UPDATE devices SET current_status = ?, current_holder_contact_id = ?, updated_at = datetime('now') WHERE device_id = ?")
          .run(hist.previous_status, restoredHolder, it.device_id);
        addDeviceHistory(db, {
          deviceId: it.device_id,
          eventType: 'Deal Cancelled (Restored)',
          relatedContactId: tx.contact_id,
          relatedTransactionId: transactionId,
          previousStatus: dev.current_status,
          newStatus: hist.previous_status,
          notes: cleanReason
        });
      }
    }

    db.prepare(`
      INSERT INTO audit_log (id, actor, action, entity_type, entity_id, details_json)
      VALUES (?, 'owner', 'CANCEL_DEAL', 'transaction', ?, ?)
    `).run(genId('aud'), transactionId, JSON.stringify({ transaction_reference: tx.transaction_reference, reason: cleanReason }));

    return {
      success: true,
      transaction_id: transactionId,
      balances: tx.contact_id ? computeContactBalances(db, tx.contact_id) : null
    };
  })();
}

/**
 * Explicit offsetting between Amount to Receive and Amount to Pay for a shared-role contact.
 */
function settleContactAccounts(db, contactId, amountInr, reason, idempotencyKey) {
  const cleanReason = String(reason || 'Settle Amount to Receive against Amount to Pay').trim();
  const idem = idempotencyKey || genId('settle');
  const existing = db.prepare('SELECT * FROM transactions WHERE idempotency_key = ?').get(idem);
  if (existing) return { duplicate: true, transaction: existing, balances: computeContactBalances(db, contactId) };

  return db.transaction(() => {
    const bal = computeContactBalances(db, contactId);
    const maxOffsetPaise = Math.min(bal.amount_to_receive_paise, bal.amount_to_pay_paise);
    if (maxOffsetPaise <= 0) {
      throw new Error('Both Amount to Receive and Amount to Pay must be greater than ₹0 to settle against each other.');
    }
    const amtPaise = amountInr ? Math.min(maxOffsetPaise, paiseFromInr(amountInr)) : maxOffsetPaise;
    if (amtPaise <= 0) throw new Error('Settlement amount must be greater than zero.');

    const txId = genId('tx');
    const txRef = nextTxRef(db);
    db.prepare(`
      INSERT INTO transactions (
        transaction_id, transaction_reference, transaction_type, contact_id,
        transaction_date, status, notes, idempotency_key
      ) VALUES (?, ?, 'Adjustment', ?, date('now'), 'active', ?, ?)
    `).run(txId, txRef, contactId, cleanReason, idem);

    appendLedgerEntry(db, {
      contactId,
      accountType: 'Amount to Receive',
      sourceTransactionId: txId,
      amountPaise: -amtPaise,
      entryType: 'Adjustment',
      reason: cleanReason
    });
    appendLedgerEntry(db, {
      contactId,
      accountType: 'Amount to Pay',
      sourceTransactionId: txId,
      amountPaise: -amtPaise,
      entryType: 'Adjustment',
      reason: cleanReason
    });

    return {
      duplicate: false,
      settled_paise: amtPaise,
      transaction: db.prepare('SELECT * FROM transactions WHERE transaction_id = ?').get(txId),
      balances: computeContactBalances(db, contactId)
    };
  })();
}

module.exports = {
  executeNewDeal,
  cancelDeal,
  settleContactAccounts,
  addDeviceHistory
};
