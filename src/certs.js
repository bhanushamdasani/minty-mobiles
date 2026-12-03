const fs = require('fs');
const path = require('path');
const os = require('os');
const forge = require('node-forge');

const certsDir = fs.existsSync('D:\\Minty Mobiles')
  ? 'D:\\Minty Mobiles\\certs'
  : path.join(__dirname, '..', 'certs');

if (!fs.existsSync(certsDir)) {
  fs.mkdirSync(certsDir, { recursive: true });
}

const CA_KEY_PATH = path.join(certsDir, 'minty-root-ca.key');
const CA_CERT_PATH = path.join(certsDir, 'minty-root-ca.crt');
const SERVER_KEY_PATH = path.join(certsDir, 'minty-server.key');
const SERVER_CERT_PATH = path.join(certsDir, 'minty-server.crt');
const SERVER_META_PATH = path.join(certsDir, 'minty-server.meta.json');

/**
 * Enumerates private RFC1918 LAN IPv4 addresses plus preferred primary IP.
 */
function getLanAddresses() {
  const interfaces = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        ips.push({ name, address: iface.address });
      }
    }
  }
  // Prefer 192.168.x.x or 10.x.x.x over virtual adapters
  ips.sort((a, b) => {
    const score = (item) => {
      if (/vEthernet|WSL|Hyper-V|VMware|VirtualBox/i.test(item.name)) return 3;
      if (item.address.startsWith('192.168.')) return 0;
      if (item.address.startsWith('10.')) return 1;
      return 2;
    };
    return score(a) - score(b);
  });
  return ips.map(i => i.address);
}

function getPrimaryLanIp() {
  const ips = getLanAddresses();
  return ips[0] || '127.0.0.1';
}

function randomSerialHex() {
  return forge.util.bytesToHex(forge.random.getBytesSync(12)).replace(/^0+/, '1');
}

function ensureRootCa() {
  if (fs.existsSync(CA_KEY_PATH) && fs.existsSync(CA_CERT_PATH)) {
    const caKeyPem = fs.readFileSync(CA_KEY_PATH, 'utf8');
    const caCertPem = fs.readFileSync(CA_CERT_PATH, 'utf8');
    return {
      key: forge.pki.privateKeyFromPem(caKeyPem),
      cert: forge.pki.certificateFromPem(caCertPem),
      certPem: caCertPem
    };
  }

  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = randomSerialHex();
  const now = new Date();
  cert.validity.notBefore = new Date(now.getTime() - 24 * 3600 * 1000);
  cert.validity.notAfter = new Date(now.getTime() + 3650 * 24 * 3600 * 1000); // 10 years

  const attrs = [
    { name: 'commonName', value: 'Minty Mobiles Local Root CA' },
    { name: 'organizationName', value: 'Minty Mobiles' },
    { name: 'countryName', value: 'IN' }
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { name: 'subjectKeyIdentifier' }
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());

  const caKeyPem = forge.pki.privateKeyToPem(keys.privateKey);
  const caCertPem = forge.pki.certificateToPem(cert);
  fs.writeFileSync(CA_KEY_PATH, caKeyPem, { mode: 0o600 });
  fs.writeFileSync(CA_CERT_PATH, caCertPem, 'utf8');

  return { key: keys.privateKey, cert, certPem: caCertPem };
}

function ensureServerTlsCert() {
  const ca = ensureRootCa();
  const lanIps = getLanAddresses();
  const allIps = Array.from(new Set(['127.0.0.1', ...lanIps])).sort();
  const dnsNames = ['localhost', 'minty-mobiles.local'];

  let needsRegen = !fs.existsSync(SERVER_KEY_PATH) || !fs.existsSync(SERVER_CERT_PATH) || !fs.existsSync(SERVER_META_PATH);
  if (!needsRegen) {
    try {
      const meta = JSON.parse(fs.readFileSync(SERVER_META_PATH, 'utf8'));
      const ageDays = (Date.now() - new Date(meta.issuedAt).getTime()) / (24 * 3600 * 1000);
      if (JSON.stringify(meta.ips) !== JSON.stringify(allIps) || ageDays > 300) {
        needsRegen = true;
      }
    } catch {
      needsRegen = true;
    }
  }

  if (!needsRegen) {
    return {
      key: fs.readFileSync(SERVER_KEY_PATH, 'utf8'),
      cert: fs.readFileSync(SERVER_CERT_PATH, 'utf8'),
      caCertPem: ca.certPem,
      lanIps,
      primaryIp: lanIps[0] || '127.0.0.1'
    };
  }

  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = randomSerialHex();

  const now = new Date();
  cert.validity.notBefore = new Date(now.getTime() - 24 * 3600 * 1000);
  // Keep <= 397 days for strict iOS 13+ / Android TLS compliance
  cert.validity.notAfter = new Date(now.getTime() + 365 * 24 * 3600 * 1000);

  const subjectAttrs = [
    { name: 'commonName', value: lanIps[0] || 'minty-mobiles.local' },
    { name: 'organizationName', value: 'Minty Mobiles' },
    { name: 'countryName', value: 'IN' }
  ];
  cert.setSubject(subjectAttrs);
  cert.setIssuer(ca.cert.subject.attributes);

  const altNames = [
    ...dnsNames.map(d => ({ type: 2, value: d })),
    ...allIps.map(ip => ({ type: 7, ip }))
  ];

  cert.setExtensions([
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames },
    { name: 'subjectKeyIdentifier' },
    { name: 'authorityKeyIdentifier', keyIdentifier: true }
  ]);

  cert.sign(ca.key, forge.md.sha256.create());

  const keyPem = forge.pki.privateKeyToPem(keys.privateKey);
  const certPem = forge.pki.certificateToPem(cert);
  fs.writeFileSync(SERVER_KEY_PATH, keyPem, { mode: 0o600 });
  fs.writeFileSync(SERVER_CERT_PATH, certPem, 'utf8');
  fs.writeFileSync(SERVER_META_PATH, JSON.stringify({
    issuedAt: new Date().toISOString(),
    ips: allIps,
    dnsNames
  }, null, 2));

  return {
    key: keyPem,
    cert: certPem,
    caCertPem: ca.certPem,
    lanIps,
    primaryIp: lanIps[0] || '127.0.0.1'
  };
}

module.exports = {
  certsDir,
  CA_CERT_PATH,
  getLanAddresses,
  getPrimaryLanIp,
  ensureRootCa,
  ensureServerTlsCert
};
