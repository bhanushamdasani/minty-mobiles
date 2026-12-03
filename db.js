const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const rootDbPath = 'D:\\Minty Mobiles\\minty_mobiles.db';
const isRootMinty = fs.existsSync('D:\\Minty Mobiles');
const dbPath = process.env.MINTY_DB_PATH || (isRootMinty ? rootDbPath : path.join(__dirname, 'minty_mobiles.db'));
const backupsDir = process.env.MINTY_BACKUPS_DIR || (isRootMinty ? 'D:\\Minty Mobiles\\backups' : path.join(__dirname, 'backups'));

if (!fs.existsSync(backupsDir)) {
  fs.mkdirSync(backupsDir, { recursive: true });
}

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

function genId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function initDatabase() {
  // Detect v3 intermediate schema (had `devices` without `ledger_entries`) and upgrade losslessly
  const existingTables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name)
  );
  let pendingV3Snapshot = null;
  if (existingTables.has('devices') && !existingTables.has('ledger_entries')) {
    const oldDealers = existingTables.has('dealers') ? db.prepare('SELECT * FROM dealers').all() : [];
    const oldCustomers = existingTables.has('customers') ? db.prepare('SELECT * FROM customers').all() : [];
    const oldDevices = db.prepare('SELECT * FROM devices').all();
    const oldTx = existingTables.has('transactions') ? db.prepare('SELECT * FROM transactions').all() : [];
    const oldEvents = existingTables.has('device_events') ? db.prepare('SELECT * FROM device_events').all() : [];

    if (oldDealers.length > 0 || oldCustomers.length > 0 || oldDevices.length > 0 || oldTx.length > 0) {
      pendingV3Snapshot = { oldDealers, oldCustomers, oldDevices, oldTx, oldEvents };
    }

    db.pragma('foreign_keys = OFF');
    db.exec(`
      DROP TABLE IF EXISTS contact_roles;
      DROP TABLE IF EXISTS contacts;
      DROP TABLE IF EXISTS whatsapp_share_log;
      DROP TABLE IF EXISTS device_events;
      DROP TABLE IF EXISTS returns;
      DROP TABLE IF EXISTS transactions;
      DROP TABLE IF EXISTS devices;
      DROP TABLE IF EXISTS customers;
      DROP TABLE IF EXISTS dealers;
      DROP TABLE IF EXISTS scan_sessions;
    `);
    db.pragma('foreign_keys = ON');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS shop_profile (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      shop_name TEXT NOT NULL DEFAULT 'Minty Mobiles',
      tagline TEXT NOT NULL DEFAULT 'Smartphone Trading & Inventory Register',
      phone TEXT NOT NULL DEFAULT '+91 99708 30989',
      address TEXT NOT NULL DEFAULT 'Shop #12, Mobile Market',
      city TEXT NOT NULL DEFAULT 'Mumbai, Maharashtra',
      warranty_terms TEXT NOT NULL DEFAULT 'Tested handset sold as per agreed terms.',
      bill_prefix TEXT NOT NULL DEFAULT 'MM',
      dead_stock_threshold_days INTEGER NOT NULL DEFAULT 25,
      auth_password_hash TEXT,
      auth_mode TEXT NOT NULL DEFAULT 'PIN' CHECK(auth_mode IN ('PIN', 'PASSWORD')),
      active_scanner_source TEXT NOT NULL DEFAULT 'PHONE' CHECK(active_scanner_source IN ('PHONE', 'GUN')),
      restrict_to_paired_scanners INTEGER NOT NULL DEFAULT 1,
      backup_retention_days INTEGER NOT NULL DEFAULT 14,
      last_auto_backup_date TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS auth_sessions (
      id TEXT PRIMARY KEY,
      token_hash TEXT UNIQUE NOT NULL,
      label TEXT NOT NULL DEFAULT 'Owner Session',
      ip TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_exp ON auth_sessions(expires_at);

    -- A. Unified Contacts & Multi-Role Tags (Customer, Vendor, Dealer Partner)
    CREATE TABLE IF NOT EXISTS contacts (
      contact_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      phone_number TEXT NOT NULL DEFAULT '',
      alternate_phone TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      credit_limit_paise INTEGER NOT NULL DEFAULT 0 CHECK(credit_limit_paise >= 0),
      due_days INTEGER NOT NULL DEFAULT 0 CHECK(due_days >= 0),
      is_system INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      deleted_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_phone_active
      ON contacts(phone_number)
      WHERE deleted_at IS NULL AND phone_number != '' AND is_system = 0;
    CREATE INDEX IF NOT EXISTS idx_contacts_name ON contacts(name);

    CREATE TABLE IF NOT EXISTS contact_roles (
      contact_id TEXT NOT NULL REFERENCES contacts(contact_id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('Customer', 'Vendor', 'Dealer Partner')),
      PRIMARY KEY (contact_id, role)
    );
    CREATE INDEX IF NOT EXISTS idx_contact_roles_role ON contact_roles(role);

    -- B. Devices (One physical phone = one permanent record; all descriptive fields nullable)
    CREATE TABLE IF NOT EXISTS devices (
      device_id TEXT PRIMARY KEY,
      internal_code TEXT UNIQUE NOT NULL,
      imei_1 TEXT,
      imei_2 TEXT,
      imei_1_rev TEXT,
      imei_2_rev TEXT,
      imei_last6 TEXT,
      serial_number TEXT,
      os_type TEXT CHECK(os_type IN ('IOS', 'ANDROID', 'OTHER') OR os_type IS NULL),
      brand TEXT,
      model TEXT,
      storage TEXT,
      colour TEXT,
      condition TEXT CHECK(condition IN ('New', 'Like New', 'Good', 'Fair', 'Faulty') OR condition IS NULL),
      grade TEXT,
      battery_health INTEGER,
      accessories TEXT,
      lock_status TEXT,
      known_defects TEXT,
      notes TEXT,
      purchase_cost_paise INTEGER CHECK(purchase_cost_paise >= 0 OR purchase_cost_paise IS NULL),
      expected_price_paise INTEGER CHECK(expected_price_paise >= 0 OR expected_price_paise IS NULL),
      last_sale_price_paise INTEGER CHECK(last_sale_price_paise >= 0 OR last_sale_price_paise IS NULL),
      source_type TEXT NOT NULL DEFAULT 'other' CHECK(source_type IN ('vendor', 'customer', 'other')),
      original_vendor_id TEXT REFERENCES contacts(contact_id),
      purchase_date TEXT,
      current_status TEXT NOT NULL DEFAULT 'In Stock' CHECK(current_status IN ('In Stock', 'With Dealer Partner', 'Sold', 'Defective', 'Returned to Vendor')),
      current_holder_contact_id TEXT REFERENCES contacts(contact_id),
      details_complete INTEGER NOT NULL DEFAULT 1,
      shop_location TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      deleted_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_imei1 ON devices(imei_1) WHERE imei_1 IS NOT NULL AND imei_1 != '' AND deleted_at IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_imei2 ON devices(imei_2) WHERE imei_2 IS NOT NULL AND imei_2 != '' AND deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_devices_imei1_rev ON devices(imei_1_rev);
    CREATE INDEX IF NOT EXISTS idx_devices_imei2_rev ON devices(imei_2_rev);
    CREATE INDEX IF NOT EXISTS idx_devices_last6 ON devices(imei_last6);
    CREATE INDEX IF NOT EXISTS idx_devices_status ON devices(current_status);
    CREATE INDEX IF NOT EXISTS idx_devices_holder ON devices(current_holder_contact_id);
    CREATE INDEX IF NOT EXISTS idx_devices_vendor ON devices(original_vendor_id);
    CREATE INDEX IF NOT EXISTS idx_devices_brand_model ON devices(brand, model);
    CREATE INDEX IF NOT EXISTS idx_devices_active_status_upd ON devices(deleted_at, current_status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_devices_incomplete ON devices(details_complete, deleted_at);

    -- C. Transactions (Bill / Deal Header; totals & balances are derived, never stored manually)
    CREATE TABLE IF NOT EXISTS transactions (
      transaction_id TEXT PRIMARY KEY,
      transaction_reference TEXT UNIQUE NOT NULL,
      transaction_type TEXT NOT NULL CHECK(transaction_type IN (
        'Vendor Stock Purchase',
        'Customer Purchase',
        'Customer Sale',
        'Customer Exchange',
        'Dealer Partner Handover',
        'Dealer Partner Confirms Sale',
        'Dealer Partner Return',
        'Customer Return',
        'Vendor Return',
        'Payment Received',
        'Payment Made',
        'Adjustment'
      )),
      contact_id TEXT REFERENCES contacts(contact_id),
      transaction_date TEXT NOT NULL,
      linked_transaction_id TEXT REFERENCES transactions(transaction_id),
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'cancelled')),
      cancel_reason TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      idempotency_key TEXT UNIQUE NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_tx_contact_created ON transactions(contact_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_tx_ref ON transactions(transaction_reference);
    CREATE INDEX IF NOT EXISTS idx_tx_type ON transactions(transaction_type);

    -- D. Transaction Items (Individual Phone Lines IN or OUT)
    CREATE TABLE IF NOT EXISTS transaction_items (
      item_id TEXT PRIMARY KEY,
      transaction_id TEXT NOT NULL REFERENCES transactions(transaction_id),
      device_id TEXT NOT NULL REFERENCES devices(device_id),
      item_direction TEXT NOT NULL CHECK(item_direction IN ('IN', 'OUT')),
      item_purpose TEXT NOT NULL CHECK(item_purpose IN ('purchase', 'sale', 'handover', 'return', 'sale_confirmation')),
      item_price_paise INTEGER NOT NULL DEFAULT 0 CHECK(item_price_paise >= 0),
      condition_at_transaction TEXT,
      notes TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_tx_items_tx ON transaction_items(transaction_id);
    CREATE INDEX IF NOT EXISTS idx_tx_items_dev ON transaction_items(device_id);

    -- E. Payments (Unified IN and OUT money movements)
    CREATE TABLE IF NOT EXISTS payments (
      payment_id TEXT PRIMARY KEY,
      contact_id TEXT NOT NULL REFERENCES contacts(contact_id),
      payment_direction TEXT NOT NULL CHECK(payment_direction IN ('IN', 'OUT')),
      amount_paise INTEGER NOT NULL CHECK(amount_paise > 0),
      payment_mode TEXT NOT NULL DEFAULT 'Cash' CHECK(payment_mode IN ('Cash', 'UPI', 'Bank', 'Other')),
      payment_date TEXT NOT NULL,
      reference_number TEXT NOT NULL DEFAULT '',
      related_transaction_id TEXT REFERENCES transactions(transaction_id),
      notes TEXT NOT NULL DEFAULT '',
      idempotency_key TEXT UNIQUE NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_payments_contact ON payments(contact_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_payments_tx ON payments(related_transaction_id);

    -- F. Ledger Entries (Append-Only Financial Truth; separate accounts)
    CREATE TABLE IF NOT EXISTS ledger_entries (
      ledger_entry_id TEXT PRIMARY KEY,
      contact_id TEXT NOT NULL REFERENCES contacts(contact_id),
      account_type TEXT NOT NULL CHECK(account_type IN ('Amount to Receive', 'Amount to Pay')),
      source_transaction_id TEXT REFERENCES transactions(transaction_id),
      source_payment_id TEXT REFERENCES payments(payment_id),
      amount_paise INTEGER NOT NULL,
      entry_type TEXT NOT NULL CHECK(entry_type IN ('Charge', 'Payment', 'Return Credit', 'Reversal', 'Adjustment')),
      reason TEXT NOT NULL DEFAULT '',
      entry_date TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_ledger_contact_created ON ledger_entries(contact_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_ledger_acct_type ON ledger_entries(account_type, entry_type);

    CREATE TRIGGER IF NOT EXISTS trg_ledger_no_update
    BEFORE UPDATE ON ledger_entries
    BEGIN
      SELECT RAISE(ABORT, 'Ledger entries are append-only; post a Reversal or Adjustment entry.');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_ledger_no_delete
    BEFORE DELETE ON ledger_entries
    BEGIN
      SELECT RAISE(ABORT, 'Ledger history cannot be deleted; post a Reversal or Adjustment entry.');
    END;

    -- G. Device History (Permanent Journey Log; never deleted)
    CREATE TABLE IF NOT EXISTS device_history (
      history_id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL REFERENCES devices(device_id),
      event_type TEXT NOT NULL,
      related_contact_id TEXT REFERENCES contacts(contact_id),
      related_transaction_id TEXT REFERENCES transactions(transaction_id),
      previous_status TEXT,
      new_status TEXT,
      event_date TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_device_history_dev ON device_history(device_id, created_at);

    CREATE TRIGGER IF NOT EXISTS trg_history_no_update
    BEFORE UPDATE ON device_history
    BEGIN
      SELECT RAISE(ABORT, 'Device history is immutable.');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_history_no_delete
    BEFORE DELETE ON device_history
    BEGIN
      SELECT RAISE(ABORT, 'Device history cannot be deleted.');
    END;

    -- H. Supporting Tables
    CREATE TABLE IF NOT EXISTS audit_log (
      id TEXT PRIMARY KEY,
      actor TEXT NOT NULL DEFAULT 'owner',
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);

    CREATE TABLE IF NOT EXISTS paired_scanners (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT 'Unknown',
      token_hash TEXT UNIQUE NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen TEXT,
      revoked_at TEXT
    );

    CREATE TABLE IF NOT EXISTS pairing_tokens (
      token_hash TEXT PRIMARY KEY,
      suggested_name TEXT NOT NULL DEFAULT 'Office Phone',
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS scan_sessions (
      id TEXT PRIMARY KEY,
      workflow_type TEXT NOT NULL,
      title TEXT NOT NULL,
      contact_id TEXT REFERENCES contacts(contact_id),
      active_side TEXT NOT NULL DEFAULT 'IN' CHECK(active_side IN ('IN', 'OUT')),
      metadata_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE', 'CLOSED')),
      allow_multi_scanner INTEGER NOT NULL DEFAULT 0,
      active_scanner_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      closed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_scan_sessions_status ON scan_sessions(status);

    CREATE TABLE IF NOT EXISTS pending_scans (
      id TEXT PRIMARY KEY,
      scan_id TEXT UNIQUE NOT NULL,
      scanner_id TEXT REFERENCES paired_scanners(id),
      raw_value TEXT NOT NULL,
      imei2_value TEXT,
      symbology TEXT NOT NULL DEFAULT 'CODE_128',
      original_session_id TEXT,
      reason TEXT NOT NULL DEFAULT 'No open deal when scan arrived',
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING', 'RESOLVED', 'DISMISSED')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      resolved_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_pending_scans_status ON pending_scans(status);

    CREATE TABLE IF NOT EXISTS stock_takes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      expected_count INTEGER NOT NULL DEFAULT 0,
      matched_count INTEGER NOT NULL DEFAULT 0,
      missing_count INTEGER NOT NULL DEFAULT 0,
      unexpected_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'IN_PROGRESS' CHECK(status IN ('IN_PROGRESS', 'COMPLETED')),
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS stock_take_items (
      id TEXT PRIMARY KEY,
      stock_take_id TEXT NOT NULL REFERENCES stock_takes(id),
      device_id TEXT REFERENCES devices(device_id),
      imei TEXT NOT NULL,
      result TEXT NOT NULL CHECK(result IN ('MATCHED', 'MISSING', 'UNEXPECTED')),
      scanned_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_stock_take_items_st ON stock_take_items(stock_take_id);

    CREATE TABLE IF NOT EXISTS catalog_models (
      id TEXT PRIMARY KEY,
      os_type TEXT NOT NULL CHECK(os_type IN ('IOS', 'ANDROID', 'OTHER')),
      brand TEXT NOT NULL,
      model_name TEXT NOT NULL,
      storage_options TEXT NOT NULL,
      ram_options TEXT NOT NULL DEFAULT '[]',
      is_active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS tac_prefixes (
      tac TEXT PRIMARY KEY,
      os_type TEXT NOT NULL CHECK(os_type IN ('IOS', 'ANDROID', 'OTHER')),
      brand TEXT NOT NULL,
      model_name TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS whatsapp_share_log (
      id TEXT PRIMARY KEY,
      share_type TEXT NOT NULL,
      device_id TEXT REFERENCES devices(device_id),
      contact_id TEXT REFERENCES contacts(contact_id),
      summary TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // Ensure shop_profile, transactions & transaction_items columns exist on upgraded DBs
  try {
    const profCols = db.pragma('table_info(shop_profile)').map(c => c.name);
    if (!profCols.includes('bill_prefix')) {
      db.exec("ALTER TABLE shop_profile ADD COLUMN bill_prefix TEXT NOT NULL DEFAULT 'MM';");
    }
    if (!profCols.includes('active_scanner_source')) {
      db.exec("ALTER TABLE shop_profile ADD COLUMN active_scanner_source TEXT NOT NULL DEFAULT 'PHONE' CHECK(active_scanner_source IN ('PHONE', 'GUN'));");
    }
    if (!profCols.includes('discount_alert_percent')) {
      db.exec("ALTER TABLE shop_profile ADD COLUMN discount_alert_percent INTEGER NOT NULL DEFAULT 0;");
    }
    if (!profCols.includes('dealer_hold_alert_days')) {
      db.exec("ALTER TABLE shop_profile ADD COLUMN dealer_hold_alert_days INTEGER NOT NULL DEFAULT 15;");
    }

    const txCols = db.pragma('table_info(transactions)').map(c => c.name);
    if (!txCols.includes('bill_discount_paise')) {
      db.exec("ALTER TABLE transactions ADD COLUMN bill_discount_paise INTEGER NOT NULL DEFAULT 0;");
    }
    if (!txCols.includes('bill_discount_reason')) {
      db.exec("ALTER TABLE transactions ADD COLUMN bill_discount_reason TEXT NOT NULL DEFAULT '';");
    }
    if (!txCols.includes('given_in_mode')) {
      db.exec("ALTER TABLE transactions ADD COLUMN given_in_mode TEXT NOT NULL DEFAULT 'OWNER';");
    }

    const tiCols = db.pragma('table_info(transaction_items)').map(c => c.name);
    if (!tiCols.includes('list_price_paise')) {
      db.exec("ALTER TABLE transaction_items ADD COLUMN list_price_paise INTEGER;");
    }
    if (!tiCols.includes('discount_paise')) {
      db.exec("ALTER TABLE transaction_items ADD COLUMN discount_paise INTEGER NOT NULL DEFAULT 0;");
    }
    if (!tiCols.includes('discount_reason')) {
      db.exec("ALTER TABLE transaction_items ADD COLUMN discount_reason TEXT NOT NULL DEFAULT '';");
    }
  } catch {}

  const profile = db.prepare('SELECT id FROM shop_profile WHERE id = 1').get();
  if (!profile) {
    db.prepare(`
      INSERT INTO shop_profile (id, shop_name, tagline, phone, address, city)
      VALUES (1, 'Minty Mobiles', 'Smartphone Trading & Inventory Register', '+91 99708 30989', 'Shop #12, Mobile Market', 'Mumbai, Maharashtra')
    `).run();
  }

  // Seed System Contact: Walk-in Customer
  const walkin = db.prepare("SELECT contact_id FROM contacts WHERE contact_id = 'cnt_walkin'").get();
  if (!walkin) {
    db.prepare(`
      INSERT INTO contacts (contact_id, name, phone_number, notes, is_system)
      VALUES ('cnt_walkin', 'Walk-in Customer', '', 'System walk-in customer (must pay in full)', 1)
    `).run();
    db.prepare("INSERT OR IGNORE INTO contact_roles (contact_id, role) VALUES ('cnt_walkin', 'Customer')").run();
  }

  if (pendingV3Snapshot) {
    migrateV3SnapshotIntoV5(pendingV3Snapshot);
  }

  upgradeExistingTerminologyChecks();
  seedCatalogAndTac();
}

function upgradeExistingTerminologyChecks() {
  const devSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='devices'").get()?.sql || '';
  const txSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='transactions'").get()?.sql || '';
  const stiSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='stock_take_items'").get()?.sql || '';
  const needsDevicesUpgrade = devSql && !devSql.includes("'With Dealer Partner'");
  const needsTxUpgrade = txSql && !txSql.includes("'Dealer Partner Handover'");
  const needsStiUpgrade = stiSql && stiSql.includes('REFERENCES devices(id)');
  if (!needsDevicesUpgrade && !needsTxUpgrade && !needsStiUpgrade) return;

  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      if (needsDevicesUpgrade) {
        db.exec(`
          CREATE TABLE devices_v5_term (
            device_id TEXT PRIMARY KEY,
            internal_code TEXT UNIQUE NOT NULL,
            imei_1 TEXT,
            imei_2 TEXT,
            imei_1_rev TEXT,
            imei_2_rev TEXT,
            imei_last6 TEXT,
            serial_number TEXT,
            os_type TEXT CHECK(os_type IN ('IOS', 'ANDROID', 'OTHER') OR os_type IS NULL),
            brand TEXT,
            model TEXT,
            storage TEXT,
            colour TEXT,
            condition TEXT CHECK(condition IN ('New', 'Like New', 'Good', 'Fair', 'Faulty') OR condition IS NULL),
            grade TEXT,
            battery_health INTEGER,
            accessories TEXT,
            lock_status TEXT,
            known_defects TEXT,
            notes TEXT,
            purchase_cost_paise INTEGER CHECK(purchase_cost_paise >= 0 OR purchase_cost_paise IS NULL),
            expected_price_paise INTEGER CHECK(expected_price_paise >= 0 OR expected_price_paise IS NULL),
            last_sale_price_paise INTEGER CHECK(last_sale_price_paise >= 0 OR last_sale_price_paise IS NULL),
            source_type TEXT NOT NULL DEFAULT 'other' CHECK(source_type IN ('vendor', 'customer', 'other')),
            original_vendor_id TEXT REFERENCES contacts(contact_id),
            purchase_date TEXT,
            current_status TEXT NOT NULL DEFAULT 'In Stock' CHECK(current_status IN ('In Stock', 'With Dealer Partner', 'Sold', 'Defective', 'Returned to Vendor')),
            current_holder_contact_id TEXT REFERENCES contacts(contact_id),
            details_complete INTEGER NOT NULL DEFAULT 1,
            shop_location TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now')),
            deleted_at TEXT
          );
          INSERT INTO devices_v5_term
          SELECT
            device_id, internal_code, imei_1, imei_2, imei_1_rev, imei_2_rev, imei_last6,
            serial_number, os_type, brand, model, storage, colour, condition, grade, battery_health,
            accessories, lock_status, known_defects, notes,
            purchase_cost_paise, expected_price_paise, last_sale_price_paise,
            source_type, original_vendor_id, purchase_date,
            CASE WHEN current_status = 'With Dealer' THEN 'With Dealer Partner' ELSE current_status END,
            current_holder_contact_id, details_complete, shop_location, created_at, updated_at, deleted_at
          FROM devices;
          DROP TABLE devices;
          ALTER TABLE devices_v5_term RENAME TO devices;
          CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_imei1 ON devices(imei_1) WHERE imei_1 IS NOT NULL AND imei_1 != '' AND deleted_at IS NULL;
          CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_imei2 ON devices(imei_2) WHERE imei_2 IS NOT NULL AND imei_2 != '' AND deleted_at IS NULL;
          CREATE INDEX IF NOT EXISTS idx_devices_imei1_rev ON devices(imei_1_rev);
          CREATE INDEX IF NOT EXISTS idx_devices_imei2_rev ON devices(imei_2_rev);
          CREATE INDEX IF NOT EXISTS idx_devices_last6 ON devices(imei_last6);
          CREATE INDEX IF NOT EXISTS idx_devices_status ON devices(current_status);
          CREATE INDEX IF NOT EXISTS idx_devices_holder ON devices(current_holder_contact_id);
          CREATE INDEX IF NOT EXISTS idx_devices_vendor ON devices(original_vendor_id);
          CREATE INDEX IF NOT EXISTS idx_devices_brand_model ON devices(brand, model);
        `);
      }

      if (needsTxUpgrade) {
        db.exec(`
          CREATE TABLE transactions_v5_term (
            transaction_id TEXT PRIMARY KEY,
            transaction_reference TEXT UNIQUE NOT NULL,
            transaction_type TEXT NOT NULL CHECK(transaction_type IN (
              'Vendor Stock Purchase',
              'Customer Purchase',
              'Customer Sale',
              'Customer Exchange',
              'Dealer Partner Handover',
              'Dealer Partner Confirms Sale',
              'Dealer Partner Return',
              'Customer Return',
              'Vendor Return',
              'Payment Received',
              'Payment Made',
              'Adjustment'
            )),
            contact_id TEXT REFERENCES contacts(contact_id),
            transaction_date TEXT NOT NULL,
            linked_transaction_id TEXT REFERENCES transactions(transaction_id),
            status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'cancelled')),
            cancel_reason TEXT NOT NULL DEFAULT '',
            notes TEXT NOT NULL DEFAULT '',
            idempotency_key TEXT UNIQUE NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          INSERT INTO transactions_v5_term
          SELECT
            transaction_id, transaction_reference,
            CASE transaction_type
              WHEN 'Dealer Handover' THEN 'Dealer Partner Handover'
              WHEN 'Dealer Sale Confirmation' THEN 'Dealer Partner Confirms Sale'
              WHEN 'Dealer Return' THEN 'Dealer Partner Return'
              ELSE transaction_type
            END,
            contact_id, transaction_date, linked_transaction_id, status, cancel_reason, notes, idempotency_key, created_at
          FROM transactions;
          DROP TABLE transactions;
          ALTER TABLE transactions_v5_term RENAME TO transactions;
          CREATE INDEX IF NOT EXISTS idx_tx_contact_created ON transactions(contact_id, created_at);
          CREATE INDEX IF NOT EXISTS idx_tx_ref ON transactions(transaction_reference);
          CREATE INDEX IF NOT EXISTS idx_tx_type ON transactions(transaction_type);
        `);
      }

      if (needsStiUpgrade) {
        db.exec(`
          CREATE TABLE stock_take_items_v5_fix (
            id TEXT PRIMARY KEY,
            stock_take_id TEXT NOT NULL REFERENCES stock_takes(id),
            device_id TEXT REFERENCES devices(device_id),
            imei TEXT NOT NULL,
            result TEXT NOT NULL CHECK(result IN ('MATCHED', 'MISSING', 'UNEXPECTED')),
            scanned_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          INSERT INTO stock_take_items_v5_fix SELECT * FROM stock_take_items;
          DROP TABLE stock_take_items;
          ALTER TABLE stock_take_items_v5_fix RENAME TO stock_take_items;
          CREATE INDEX IF NOT EXISTS idx_stock_take_items_st ON stock_take_items(stock_take_id);
        `);
      }
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

function migrateV3SnapshotIntoV5({ oldDealers, oldCustomers, oldDevices, oldTx, oldEvents }) {
  db.transaction(() => {
    for (const d of oldDealers) {
      db.prepare(`
        INSERT OR IGNORE INTO contacts (contact_id, name, phone_number, alternate_phone, city, address, notes, credit_limit_paise, due_days, created_at, updated_at, deleted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(d.id, d.name, d.phone || '', d.alt_phone || '', d.city || '', d.address || '', d.notes || '', d.credit_limit_paise || 0, d.due_days || 0, d.created_at, d.updated_at, d.deleted_at);
      const isVendor = oldDevices.some(dv => dv.purchase_dealer_id === d.id);
      const isDealer = oldDevices.some(dv => dv.current_dealer_id === d.id);
      if (isVendor) db.prepare("INSERT OR IGNORE INTO contact_roles (contact_id, role) VALUES (?, 'Vendor')").run(d.id);
      if (isDealer || !isVendor) db.prepare("INSERT OR IGNORE INTO contact_roles (contact_id, role) VALUES (?, 'Dealer Partner')").run(d.id);
    }

    for (const c of oldCustomers) {
      db.prepare(`
        INSERT OR IGNORE INTO contacts (contact_id, name, phone_number, alternate_phone, city, address, notes, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(c.id, c.full_name, c.phone || '', c.alt_phone || '', c.city || '', c.address || '', c.notes || '', c.created_at, c.updated_at);
      db.prepare("INSERT OR IGNORE INTO contact_roles (contact_id, role) VALUES (?, 'Customer')").run(c.id);
    }

    const statusMap = {
      IN_STOCK: 'In Stock',
      RETURNED_AVAILABLE: 'In Stock',
      WITH_DEALER: 'With Dealer Partner',
      SOLD_SETTLED: 'Sold',
      DEFECTIVE: 'Defective',
      RETURNED_TO_SUPPLIER: 'Returned to Vendor'
    };

    let idx = 1;
    for (const dv of oldDevices) {
      const code = `MM-DEV-${String(idx++).padStart(4, '0')}`;
      const newStatus = statusMap[dv.status] || 'In Stock';
      const holderId = dv.current_dealer_id || dv.current_customer_id || null;
      db.prepare(`
        INSERT OR IGNORE INTO devices (
          device_id, internal_code, imei_1, imei_2, imei_1_rev, imei_2_rev, imei_last6,
          serial_number, os_type, brand, model, storage, colour, grade, battery_health,
          notes, purchase_cost_paise, expected_price_paise, last_sale_price_paise,
          source_type, original_vendor_id, purchase_date, current_status, current_holder_contact_id,
          details_complete, shop_location, created_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'vendor', ?, ?, ?, ?, 1, ?, ?, ?, ?)
      `).run(
        dv.id, code, dv.imei1, dv.imei2, dv.imei1_rev, dv.imei2_rev, dv.imei_last6,
        dv.serial_number, dv.os_type, dv.brand, dv.model_name, dv.storage, dv.colour, dv.grade, dv.ios_battery_health,
        dv.notes, dv.cost_price_paise, dv.target_price_paise, dv.last_sale_price_paise,
        dv.purchase_dealer_id, dv.purchase_date, newStatus, holderId,
        dv.shop_location, dv.added_at, dv.updated_at, dv.deleted_at
      );
    }

    let refSeq = 1;
    const batchToTxId = new Map();
    for (const t of oldTx) {
      const contactId = t.dealer_id || t.customer_id || null;
      const dt = String(t.created_at || '').slice(0, 10) || new Date().toISOString().slice(0, 10);
      if (t.type === 'PURCHASE' || t.type === 'SALE') {
        const txType = t.type === 'PURCHASE' ? 'Vendor Stock Purchase' : (t.dealer_id ? 'Dealer Partner Handover' : 'Customer Sale');
        const txRef = t.invoice_number || `MM-V3-${String(refSeq++).padStart(4, '0')}`;
        db.prepare(`
          INSERT OR IGNORE INTO transactions (transaction_id, transaction_reference, transaction_type, contact_id, transaction_date, status, notes, idempotency_key, created_at)
          VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)
        `).run(t.id, txRef, txType, contactId, dt, t.note || '', t.idempotency_key, t.created_at);
        if (t.batch_id) batchToTxId.set(t.batch_id, t.id);
        if (t.device_id) {
          db.prepare(`
            INSERT OR IGNORE INTO transaction_items (item_id, transaction_id, device_id, item_direction, item_purpose, item_price_paise)
            VALUES (?, ?, ?, ?, ?, ?)
          `).run(genId('itm'), t.id, t.device_id, t.type === 'PURCHASE' ? 'IN' : 'OUT', t.type === 'PURCHASE' ? 'purchase' : (t.dealer_id ? 'handover' : 'sale'), t.amount_paise);
        }
        if (contactId && t.amount_paise > 0) {
          const acct = t.type === 'PURCHASE' ? 'Amount to Pay' : 'Amount to Receive';
          db.prepare(`
            INSERT INTO ledger_entries (ledger_entry_id, contact_id, account_type, source_transaction_id, amount_paise, entry_type, reason, entry_date, created_at)
            VALUES (?, ?, ?, ?, ?, 'Charge', ?, ?, ?)
          `).run(genId('ldg'), contactId, acct, t.id, t.amount_paise, t.note || txType, dt, t.created_at);
        }
      } else if (t.type === 'PAYMENT_MADE' || t.type === 'PAYMENT_RECEIVED') {
        const dir = t.type === 'PAYMENT_RECEIVED' ? 'IN' : 'OUT';
        const acct = dir === 'IN' ? 'Amount to Receive' : 'Amount to Pay';
        const mode = ['CASH', 'UPI', 'BANK'].includes(t.payment_mode) ? (t.payment_mode === 'CASH' ? 'Cash' : t.payment_mode === 'BANK' ? 'Bank' : 'UPI') : 'Other';
        const linkedId = (t.batch_id && batchToTxId.get(t.batch_id)) || null;
        if (contactId && t.amount_paise > 0) {
          db.prepare(`
            INSERT OR IGNORE INTO payments (payment_id, contact_id, payment_direction, amount_paise, payment_mode, payment_date, reference_number, related_transaction_id, notes, idempotency_key, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(t.id, contactId, dir, t.amount_paise, mode, dt, t.reference || '', linkedId, t.note || '', t.idempotency_key, t.created_at);
          db.prepare(`
            INSERT INTO ledger_entries (ledger_entry_id, contact_id, account_type, source_transaction_id, source_payment_id, amount_paise, entry_type, reason, entry_date, created_at)
            VALUES (?, ?, ?, ?, ?, ?, 'Payment', ?, ?, ?)
          `).run(genId('ldg'), contactId, acct, linkedId, t.id, -t.amount_paise, t.note || 'Payment', dt, t.created_at);
        }
      }
    }

    for (const ev of oldEvents) {
      db.prepare(`
        INSERT OR IGNORE INTO device_history (history_id, device_id, event_type, related_contact_id, related_transaction_id, previous_status, new_status, event_date, notes, created_at)
        VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
      `).run(ev.id, ev.device_id, ev.event_type === 'STOCK_IN' ? 'Vendor Stock Purchase' : 'Customer Sale', ev.dealer_id || ev.customer_id, ev.transaction_id, ev.event_type === 'STOCK_IN' ? 'In Stock' : 'Sold', String(ev.created_at || '').slice(0, 10) || new Date().toISOString().slice(0, 10), ev.summary || '', ev.created_at);
    }
  })();
}

function seedCatalogAndTac() {
  const catCount = db.prepare('SELECT COUNT(*) as cnt FROM catalog_models').get().cnt;
  if (catCount === 0) {
    const models = [
      ['cat_ip17pm', 'IOS', 'Apple', 'iPhone 17 Pro Max', '["256GB","512GB","1TB"]', '[]'],
      ['cat_ip17', 'IOS', 'Apple', 'iPhone 17', '["128GB","256GB","512GB"]', '[]'],
      ['cat_ip16pm', 'IOS', 'Apple', 'iPhone 16 Pro Max', '["256GB","512GB","1TB"]', '[]'],
      ['cat_ip16p', 'IOS', 'Apple', 'iPhone 16 Pro', '["128GB","256GB","512GB","1TB"]', '[]'],
      ['cat_ip16', 'IOS', 'Apple', 'iPhone 16', '["128GB","256GB","512GB"]', '[]'],
      ['cat_ip15p', 'IOS', 'Apple', 'iPhone 15 Pro', '["128GB","256GB","512GB","1TB"]', '[]'],
      ['cat_ip15', 'IOS', 'Apple', 'iPhone 15', '["128GB","256GB","512GB"]', '[]'],
      ['cat_ip14', 'IOS', 'Apple', 'iPhone 14', '["128GB","256GB","512GB"]', '[]'],
      ['cat_ip13', 'IOS', 'Apple', 'iPhone 13', '["128GB","256GB","512GB"]', '[]'],
      ['cat_ip11', 'IOS', 'Apple', 'iPhone 11', '["64GB","128GB","256GB"]', '[]'],
      ['cat_s24u', 'ANDROID', 'Samsung', 'Galaxy S24 Ultra', '["256GB","512GB","1TB"]', '["12GB"]'],
      ['cat_s24', 'ANDROID', 'Samsung', 'Galaxy S24', '["128GB","256GB"]', '["8GB"]'],
      ['cat_s23u', 'ANDROID', 'Samsung', 'Galaxy S23 Ultra', '["256GB","512GB"]', '["12GB"]'],
      ['cat_op12', 'ANDROID', 'OnePlus', 'OnePlus 12', '["256GB","512GB"]', '["12GB","16GB"]'],
      ['cat_px9p', 'ANDROID', 'Google', 'Pixel 9 Pro', '["128GB","256GB","512GB"]', '["16GB"]'],
      ['cat_x14', 'ANDROID', 'Xiaomi', 'Xiaomi 14', '["256GB","512GB"]', '["12GB"]'],
      ['cat_vivo100', 'ANDROID', 'Vivo', 'Vivo X100 Pro', '["256GB","512GB"]', '["16GB"]'],
      ['cat_nothing2', 'ANDROID', 'Nothing', 'Nothing Phone (2)', '["128GB","256GB","512GB"]', '["8GB","12GB"]']
    ];
    const ins = db.prepare('INSERT INTO catalog_models (id, os_type, brand, model_name, storage_options, ram_options) VALUES (?, ?, ?, ?, ?, ?)');
    db.transaction(() => {
      for (const m of models) ins.run(...m);
    })();
  }

  const tacCount = db.prepare('SELECT COUNT(*) as cnt FROM tac_prefixes').get().cnt;
  if (tacCount === 0) {
    const tacs = [
      ['35918204', 'IOS', 'Apple', 'iPhone 14'],
      ['35198402', 'IOS', 'Apple', 'iPhone 13'],
      ['35449123', 'IOS', 'Apple', 'iPhone 15 Pro'],
      ['35678912', 'IOS', 'Apple', 'iPhone 15'],
      ['35391208', 'IOS', 'Apple', 'iPhone 16 Pro'],
      ['86928401', 'ANDROID', 'Samsung', 'Galaxy S24 Ultra'],
      ['35219845', 'ANDROID', 'Samsung', 'Galaxy S23 Ultra'],
      ['86209481', 'ANDROID', 'OnePlus', 'OnePlus 12'],
      ['35891234', 'ANDROID', 'Google', 'Pixel 9 Pro'],
      ['86741230', 'ANDROID', 'Xiaomi', 'Xiaomi 14']
    ];
    const insTac = db.prepare('INSERT OR IGNORE INTO tac_prefixes (tac, os_type, brand, model_name) VALUES (?, ?, ?, ?)');
    db.transaction(() => {
      for (const t of tacs) insTac.run(...t);
    })();
  }
}

async function createDatabaseBackup(reason = 'manual') {
  db.pragma('wal_checkpoint(TRUNCATE)');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const safeReason = String(reason).replace(/[^a-zA-Z0-9_-]/g, '');
  const filename = `minty_mobiles_${safeReason}_${stamp}.db`;
  const destPath = path.join(backupsDir, filename);
  await db.backup(destPath);
  pruneOldBackups();
  return { filename, destPath };
}

function pruneOldBackups() {
  try {
    const prof = db.prepare('SELECT backup_retention_days FROM shop_profile WHERE id = 1').get();
    const keepCount = Math.max(3, (prof && prof.backup_retention_days) || 14);
    const files = fs.readdirSync(backupsDir)
      .filter(f => f.endsWith('.db') && f.startsWith('minty_mobiles_auto_'))
      .map(f => ({ name: f, mtime: fs.statSync(path.join(backupsDir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (let i = keepCount; i < files.length; i++) {
      fs.unlinkSync(path.join(backupsDir, files[i].name));
    }
  } catch {}
}

async function ensureDailyAutoBackup() {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const prof = db.prepare('SELECT last_auto_backup_date FROM shop_profile WHERE id = 1').get();
    if (!prof || prof.last_auto_backup_date !== today) {
      await createDatabaseBackup('auto');
      db.prepare('UPDATE shop_profile SET last_auto_backup_date = ? WHERE id = 1').run(today);
    }
  } catch (err) {
    console.warn('Auto daily backup notice:', err.message);
  }
}

module.exports = {
  db,
  dbPath,
  backupsDir,
  genId,
  initDatabase,
  createDatabaseBackup,
  ensureDailyAutoBackup
};
