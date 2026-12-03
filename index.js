const { app, BrowserWindow, Menu, shell } = require('electron');
const path = require('path');
const http = require('http');
const fs = require('fs');
const { spawn } = require('child_process');

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  process.exit(0);
}

let mainWindow = null;
let serverProcess = null;
const PORT = 8080;

function logDebug(msg) {
  try {
    fs.appendFileSync(path.join(__dirname, 'electron_debug.log'), `[${new Date().toISOString()}] ${msg}\n`);
  } catch(e) {}
}

function startBackendServer() {
  const localNode = path.join(__dirname, 'engine', 'node.exe');
  const nodeBinary = fs.existsSync(localNode) ? localNode : 'node';
  const serverScript = path.join(__dirname, 'server.js');

  logDebug(`Starting server with binary: ${nodeBinary}, script: ${serverScript}`);

  serverProcess = spawn(nodeBinary, [serverScript], {
    cwd: __dirname,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  serverProcess.stdout.on('data', (d) => logDebug(`STDOUT: ${d}`));
  serverProcess.stderr.on('data', (d) => logDebug(`STDERR: ${d}`));

  serverProcess.on('error', (err) => {
    logDebug(`SPAWN ERROR: ${err.message}`);
  });

  serverProcess.on('exit', (code) => {
    logDebug(`Server exited with code: ${code}`);
  });
}

function createWindow() {
  logDebug('Creating BrowserWindow');
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1100,
    minHeight: 700,
    title: 'Minty Mobiles',
    icon: path.join(__dirname, 'logo.ico'),
    autoHideMenuBar: true,
    show: false,
    backgroundColor: '#ffffff',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  Menu.setApplicationMenu(null);

  function pollServer(retries = 40) {
    http.get(`http://127.0.0.1:${PORT}/api/stats`, (res) => {
      logDebug('Backend server is alive and responded!');
      mainWindow.loadURL(`http://127.0.0.1:${PORT}`);
      mainWindow.once('ready-to-show', () => {
        mainWindow.maximize();
        mainWindow.show();
      });
    }).on('error', (err) => {
      if (retries > 0) {
        setTimeout(() => pollServer(retries - 1), 250);
      } else {
        logDebug('Server polling timeout, attempting loadURL anyway');
        mainWindow.loadURL(`http://127.0.0.1:${PORT}`);
        mainWindow.show();
      }
    });
  }

  pollServer();

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://wa.me/') || url.startsWith('https://api.whatsapp.com/')) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(() => {
  logDebug('app.whenReady fired');
  startBackendServer();
  createWindow();
});

app.on('window-all-closed', () => {
  if (serverProcess) {
    try {
      serverProcess.kill();
    } catch (e) {}
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  if (serverProcess) {
    try {
      serverProcess.kill();
    } catch (e) {}
  }
});
