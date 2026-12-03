/**
 * IMEI validation, Luhn checksum, barcode classification, and offline TAC lookup.
 */

function normalizeDigits(val) {
  return String(val || '').replace(/\D/g, '');
}

function reverseStr(s) {
  return String(s || '').split('').reverse().join('');
}

/**
 * Validates exact 15-digit IMEI using the standard Luhn (Mod-10) algorithm.
 */
function luhnCheck(imei15) {
  const clean = normalizeDigits(imei15);
  if (!/^\d{15}$/.test(clean)) return false;

  let sum = 0;
  for (let i = 0; i < 15; i++) {
    let d = clean.charCodeAt(i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/**
 * Classifies a scanned barcode string from a *#06# screen or box label.
 * Rejects EID (32 digits), MEID (14 hex), and serials as primary IMEI,
 * while optionally returning them as secondary metadata.
 */
function classifyScannedCode(rawValue) {
  const raw = String(rawValue || '').trim();
  const digits = normalizeDigits(raw);

  // Exact 15-digit numeric with valid Luhn -> valid IMEI
  if (/^\d{15}$/.test(raw) || (/^\d{15}$/.test(digits) && raw.length <= 18)) {
    if (luhnCheck(digits)) {
      return { kind: 'IMEI', imei: digits, valid: true };
    }
    return { kind: 'INVALID_LUHN', raw, digits, valid: false, reason: '15 digits failed Luhn checksum' };
  }

  // EID is typically 32 numeric digits on eSIM phones
  if (/^\d{30,34}$/.test(digits)) {
    return { kind: 'EID', value: digits, valid: false, reason: 'EID barcode ignored (not an IMEI)' };
  }

  // MEID is 14 hex digits (sometimes 14 digits)
  const cleanUpper = raw.replace(/[^0-9A-Za-z]/g, '').toUpperCase();
  if (/^[0-9A-F]{14}$/.test(cleanUpper)) {
    return { kind: 'MEID', value: cleanUpper, valid: false, reason: 'MEID barcode ignored (not a 15-digit IMEI)' };
  }

  // Serial number (alphanumeric 8-14 chars, e.g. Apple 10-12 char serial)
  if (/^[A-Z0-9]{8,14}$/.test(cleanUpper) && /[A-Z]/.test(cleanUpper)) {
    return { kind: 'SERIAL', value: cleanUpper, valid: false, reason: 'Serial barcode detected (not an IMEI)' };
  }

  return { kind: 'INVALID', raw, valid: false, reason: 'Expected a valid 15-digit IMEI' };
}

/**
 * Extracts all valid 15-digit Luhn IMEIs from raw text / OCR output.
 */
function extractImeisFromText(text) {
  const found = [];
  const seen = new Set();
  const cleaned = String(text || '').replace(/IMEI\s*[12]?\s*[:#\-]?/gi, ' ');
  const matches = cleaned.match(/\b\d{15}\b|\b\d[\d\s-]{13,18}\d\b/g) || [];
  for (const m of matches) {
    const d = normalizeDigits(m);
    if (d.length === 15 && luhnCheck(d) && !seen.has(d)) {
      seen.add(d);
      found.push(d);
    }
  }
  return found;
}

/**
 * Looks up brand/model hints from the local tac_prefixes table (first 8 digits).
 */
function lookupTac(db, imei15) {
  if (!db || !imei15 || imei15.length < 8) return null;
  const tac8 = imei15.slice(0, 8);
  const exact = db.prepare('SELECT tac, os_type, brand, model_name FROM tac_prefixes WHERE tac = ?').get(tac8);
  if (exact) return exact;

  // Fallback on 6-digit reporting body / brand hint if available
  const tac6 = imei15.slice(0, 6);
  const partial = db.prepare('SELECT tac, os_type, brand, model_name FROM tac_prefixes WHERE tac LIKE ? LIMIT 1').get(tac6 + '%');
  return partial || null;
}

module.exports = {
  normalizeDigits,
  reverseStr,
  luhnCheck,
  classifyScannedCode,
  extractImeisFromText,
  lookupTac
};
