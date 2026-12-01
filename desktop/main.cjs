const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const http = require('node:http');

let mainWindow = null;
const PORT = process.env.PORT || 3344;
const SERVER_URL = `http://127.0.0.1:${PORT}`;

function checkServerReady(timeoutMs = 15000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const interval = setInterval(() => {
      http
        .get(`${SERVER_URL}/api/health`, (res) => {
          if (res.statusCode === 200) {
            clearInterval(interval);
            resolve();
          }
        })
        .on('error', () => {
          if (Date.now() - start > timeoutMs) {
            clearInterval(interval);
            reject(new Error('Timed out waiting for local backend engine.'));
          }
        });
    }, 300);
  });
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 840,
    minHeight: 640,
    title: 'Calendar Filler & Sorter',
    icon: path.join(__dirname, '..', 'public', 'pwa-512x512.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
    autoHideMenuBar: true,
  });

  await mainWindow.loadURL(SERVER_URL);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  try {
    await checkServerReady();
    await createWindow();
  } catch (err) {
    console.error('Failed to launch application window:', err);
    app.quit();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
