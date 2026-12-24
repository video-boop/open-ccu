// Open CCU desktop shell. Starts the same local Node server the CLI uses,
// then opens a native window. Closing the app stops the server and demo cameras.
import { app, BrowserWindow, Menu, clipboard, dialog, nativeTheme, session, shell } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULT_PORT, findOpenPort, lanUrl, localUrl } from './lan.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ICON = join(HERE, 'icon.png');

nativeTheme.themeSource = 'dark';
app.setName('Open CCU');

let mainWindow = null;
let serverApi = null;
let runtime = {
  port: DEFAULT_PORT,
  demo: true,
  localUrl: localUrl(DEFAULT_PORT),
  lanUrl: lanUrl(DEFAULT_PORT),
};
let stopping = false;

function prefsFile() {
  return join(app.getPath('userData'), 'desktop.json');
}

function readPrefs() {
  try { return JSON.parse(readFileSync(prefsFile(), 'utf8')); } catch { return {}; }
}

function writePrefs(prefs) {
  mkdirSync(app.getPath('userData'), { recursive: true });
  writeFileSync(prefsFile(), JSON.stringify(prefs, null, 2));
}

function applyDesktopEnv(port) {
  const dataDir = app.getPath('userData');
  mkdirSync(dataDir, { recursive: true });
  process.env.OPEN_CCU_DATA = dataDir;
  process.env.HOST = '0.0.0.0';
  process.env.PORT = String(port);
  const prefs = readPrefs();
  if (prefs.demo === true) process.env.OPEN_CCU_DEMO = '1';
  else if (prefs.demo === false) process.env.OPEN_CCU_DEMO = '0';
}

async function startServer() {
  const port = await findOpenPort(Number(process.env.OPEN_CCU_DESKTOP_PORT) || DEFAULT_PORT);
  applyDesktopEnv(port);
  serverApi = await import(pathToFileURL(join(HERE, '..', 'server.js')).href);
  const info = serverApi.openCcuInfo();
  runtime = {
    port: info.port,
    demo: !!info.demo,
    localUrl: localUrl(info.port),
    lanUrl: lanUrl(info.port),
  };
}

async function stopServer() {
  if (!serverApi?.stopOpenCcu) return;
  const stop = serverApi.stopOpenCcu;
  serverApi = null;
  await stop();
}

function grantMediaPermissions() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === 'media' || permission === 'fullscreen' || permission === 'clipboard-sanitized-write');
  });
  ses.setPermissionCheckHandler((_wc, permission) => (
    permission === 'media' || permission === 'fullscreen' || permission === 'clipboard-sanitized-write'
  ));
}

function copyLanUrl() {
  clipboard.writeText(runtime.lanUrl);
  if (mainWindow) {
    dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: 'LAN URL copied',
      message: runtime.lanUrl,
      detail: 'Open this address on an iPad or second operator laptop on the same show network.',
      buttons: ['OK'],
    });
  }
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    }] : []),
    {
      label: 'Control',
      submenu: [
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => mainWindow?.reload() },
        { label: `Copy LAN URL (${runtime.lanUrl})`, accelerator: 'CmdOrCtrl+Shift+L', click: copyLanUrl },
        { label: 'Open in Browser', accelerator: 'CmdOrCtrl+Shift+O', click: () => shell.openExternal(runtime.localUrl) },
        {
          label: 'Toggle Simulator Mode',
          type: 'checkbox',
          checked: runtime.demo,
          click: async () => {
            writePrefs({ ...readPrefs(), demo: !runtime.demo });
            await stopServer();
            app.relaunch();
            app.exit(0);
          },
        },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit', label: 'Quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'togglefullscreen' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
      ],
    },
    {
      role: 'windowMenu',
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    useContentSize: true,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#141618',
    title: 'Open CCU',
    icon: existsSync(ICON) ? ICON : undefined,
    autoHideMenuBar: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  // Links that leave the panel (the licence link in the footer) open in the
  // system browser instead of a second, bare app window.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.loadURL(runtime.localUrl);
  mainWindow.on('closed', () => { mainWindow = null; });
}

async function boot() {
  app.setAboutPanelOptions({
    applicationName: 'Open CCU',
    applicationVersion: app.getVersion(),
    copyright: 'GNU AGPL-3.0-only',
    credits: 'ProductionSuite warm graphite camera control. Independent open-source project.',
  });
  grantMediaPermissions();
  await startServer();
  buildMenu();
  createWindow();
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(boot).catch((err) => {
    dialog.showErrorBox('Open CCU failed to start', err?.stack || String(err));
    app.quit();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && runtime.localUrl) createWindow();
  });

  app.on('window-all-closed', () => { app.quit(); });

  app.on('before-quit', (event) => {
    if (stopping || !serverApi) return;
    event.preventDefault();
    stopping = true;
    stopServer().finally(() => app.exit(0));
  });
}
