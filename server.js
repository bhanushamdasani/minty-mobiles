const express = require('express');
const http = require('http');
const https = require('https');
const path = require('path');
const { initDatabase, ensureDailyAutoBackup } = require('./db');
const { lanOnlyMiddleware } = require('./src/auth');
const { ensureServerTlsCert, getPrimaryLanIp } = require('./src/certs');
const { attachWebSocketServers } = require('./src/scannerLink');
const { buildAuthAndSystemRouter } = require('./src/routes/authAndSystem');
const { buildScannerRouter } = require('./src/routes/scannerRoutes');
const { buildDealsAndPeopleRouter } = require('./src/routes/dealsAndPeople');
const { startRemoteOwnerServer, stopRemoteTunnel } = require('./src/remoteOwnerTunnel');

const HTTP_PORT = parseInt(process.env.PORT || '8080', 10);
const HTTPS_PORT = parseInt(process.env.HTTPS_PORT || '8443', 10);

initDatabase();
ensureDailyAutoBackup();
setInterval(ensureDailyAutoBackup, 6 * 3600 * 1000);

const app = express();
app.disable('x-powered-by');
app.use(lanOnlyMiddleware);
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));

app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.includes(`${path.sep}vendor${path.sep}`)) {
      res.setHeader('Cache-Control', 'public, max-age=604800');
    } else if (filePath.endsWith('.html') || filePath.endsWith('.js') || filePath.endsWith('.css')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
  }
}));

app.get('/scanner', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'scanner.html'));
});

app.use(buildAuthAndSystemRouter({ httpPort: HTTP_PORT, httpsPort: HTTPS_PORT }));
app.use(buildScannerRouter({ httpPort: HTTP_PORT, httpsPort: HTTPS_PORT }));
app.use(buildDealsAndPeopleRouter());

app.use((err, req, res, next) => {
  console.error('Unhandled server error:', err);
  res.status(500).json({ error: 'Internal server error.' });
});

const tlsCreds = ensureServerTlsCert();
const httpServer = http.createServer(app);
const httpsServer = https.createServer({ key: tlsCreds.key, cert: tlsCreds.cert }, app);

attachWebSocketServers([httpServer, httpsServer]);

httpServer.listen(HTTP_PORT, '0.0.0.0', () => {
  const ip = getPrimaryLanIp();
  console.log(`[HTTP]  Desktop: http://127.0.0.1:${HTTP_PORT} | Cert Setup: http://${ip}:${HTTP_PORT}/setup-cert`);
});

httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
  const ip = getPrimaryLanIp();
  console.log(`[HTTPS] Phone Scanner PWA: https://${ip}:${HTTPS_PORT}/scanner`);
});

const remoteOwnerServer = startRemoteOwnerServer();

process.on('SIGINT', () => { stopRemoteTunnel(); process.exit(0); });
process.on('SIGTERM', () => { stopRemoteTunnel(); process.exit(0); });
process.on('exit', () => { stopRemoteTunnel(); });

module.exports = { app, httpServer, httpsServer, remoteOwnerServer };
