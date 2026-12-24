import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, screen, session, shell, systemPreferences } from 'electron';
import { AuthCallbackQueue, focusDesktopWindow } from './authCallbackQueue.js';
import { installContextMenu } from './contextMenu.js';
import { findDesktopAuthCallback, parseDesktopAuthCallback } from './deepLinks.js';
import {
  AUTH_CALLBACK_CHANNEL,
  AUTH_CALLBACK_READY_CHANNEL,
  SET_THEME_SOURCE_CHANNEL,
  START_BROWSER_LOGIN_CHANNEL,
  type DesktopAuthCallback,
} from './ipc.js';
import { offlinePageUrl } from './offlinePage.js';
import {
  isAllowedAppNavigation,
  isAllowedBrowserLoginUrl,
  isAllowedPermission,
  isSafeExternalUrl,
  resolveAppOrigin,
} from './security.js';
import { isWindowVisible, loadWindowState, saveWindowState } from './windowState.js';

const PROTOCOL = 'signote';
// Must match build.appId so Windows groups the taskbar button with the
// Start-menu shortcut the NSIS installer creates.
const APP_USER_MODEL_ID = 'app.signote.desktop';
// Cookie encryption was enabled in the original partition. Electron documents
// disabling that fuse as a one-way transition that leaves the old cookie store
// unreadable, so the unencrypted personal-build channel starts with a clean DB.
const SESSION_PARTITION = 'persist:signote-v2';
const DEFAULT_WINDOW_BOUNDS = { width: 1280, height: 820 };
const MIN_WINDOW_SIZE = { minWidth: 900, minHeight: 640 };
const WINDOW_BACKGROUND = '#09090b';
const ERR_ABORTED = -3;

let mainWindow: BrowserWindow | null = null;
const authCallbackQueue = new AuthCallbackQueue();
const appOrigin = resolveAppOrigin(app.isPackaged);

function focusMainWindow(): void {
  focusDesktopWindow(mainWindow);
}

function flushAuthCallback(): void {
  if (!mainWindow) return;
  authCallbackQueue.flush((callback) => mainWindow?.webContents.send(AUTH_CALLBACK_CHANNEL, callback));
}

function handleAuthCallback(callback: DesktopAuthCallback | null): void {
  if (!callback) return;
  authCallbackQueue.receive(callback);
  focusMainWindow();
  flushAuthCallback();
}

function registerProtocol(): void {
  if (process.defaultApp && process.argv[1]) {
    app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
    return;
  }

  app.setAsDefaultProtocolClient(PROTOCOL);
}

function openExternal(rawUrl: string): void {
  if (!isSafeExternalUrl(rawUrl)) return;
  void shell.openExternal(rawUrl);
}

async function grantPermission(permission: string): Promise<boolean> {
  // macOS keeps its own per-app camera consent and only asks once; after a
  // refusal this resolves false and the page explains the alternatives.
  if (permission === 'media' && process.platform === 'darwin') return systemPreferences.askForMediaAccess('camera');
  return true;
}

async function configureSession(): Promise<void> {
  const desktopSession = session.fromPartition(SESSION_PARTITION);

  desktopSession.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    if (!isAllowedPermission(permission, details.requestingUrl, appOrigin, details)) {
      callback(false);
      return;
    }
    grantPermission(permission).then(callback, () => callback(false));
  });
  desktopSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin, details) =>
    isAllowedPermission(permission, requestingOrigin, appOrigin, details),
  );
  await desktopSession.clearStorageData({ storages: ['serviceworkers'] });
}

function configureIpc(): void {
  ipcMain.on(SET_THEME_SOURCE_CHANNEL, (event, theme: unknown) => {
    const frame = event.senderFrame;
    if (!frame || frame !== event.sender.mainFrame || !isAllowedAppNavigation(frame.url, appOrigin)) return;
    if (theme === 'system' || theme === 'light' || theme === 'dark') nativeTheme.themeSource = theme;
  });

  ipcMain.handle(START_BROWSER_LOGIN_CHANNEL, async (event, rawUrl: unknown) => {
    if (event.sender !== mainWindow?.webContents || typeof rawUrl !== 'string') {
      throw new Error('Rejected desktop browser-login request');
    }
    if (!isAllowedBrowserLoginUrl(rawUrl, appOrigin)) {
      throw new Error('Rejected untrusted desktop browser-login URL');
    }

    await shell.openExternal(rawUrl);
  });

  ipcMain.on(AUTH_CALLBACK_READY_CHANNEL, (event) => {
    if (event.sender !== mainWindow?.webContents) return;
    authCallbackQueue.markRendererReady();
    flushAuthCallback();
  });
}

const webPreferences: Electron.WebPreferences = {
  preload: path.join(__dirname, 'preload.js'),
  partition: SESSION_PARTITION,
  nodeIntegration: false,
  contextIsolation: true,
  sandbox: true,
  webSecurity: true,
  spellcheck: true,
  devTools: !app.isPackaged,
  additionalArguments: [`--signote-app-version=${app.getVersion()}`],
};

function confirmLeave(window: BrowserWindow): boolean {
  const choice = dialog.showMessageBoxSync(window, {
    type: 'warning',
    message: 'Leave this page?',
    detail: 'Something is still in progress. Leaving now will interrupt it.',
    buttons: ['Leave', 'Stay'],
    defaultId: 1,
    cancelId: 1,
  });
  return choice === 0;
}

/** Applied to the main window and to every window the app opens from it. */
function secureWindow(window: BrowserWindow): void {
  const { webContents } = window;

  const guardNavigation = (event: Electron.Event, targetUrl: string): void => {
    if (isAllowedAppNavigation(targetUrl, appOrigin)) return;

    event.preventDefault();
    openExternal(targetUrl);
  };

  webContents.on('will-navigate', guardNavigation);
  webContents.on('will-redirect', guardNavigation);
  webContents.setWindowOpenHandler(({ url }) => {
    // The app's own "open in a new tab" links. In the system browser they would
    // meet a different session, usually signed out.
    if (isAllowedAppNavigation(url, appOrigin)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          ...DEFAULT_WINDOW_BOUNDS,
          ...MIN_WINDOW_SIZE,
          autoHideMenuBar: true,
          backgroundColor: WINDOW_BACKGROUND,
          title: 'SigNote',
          webPreferences,
        },
      };
    }
    openExternal(url);
    return { action: 'deny' };
  });
  webContents.on('did-create-window', secureWindow);

  // Electron has no built-in "leave page?" prompt: an unhandled `beforeunload`
  // just makes the window ignore close, reload and quit.
  webContents.on('will-prevent-unload', (event) => {
    if (confirmLeave(window)) event.preventDefault();
  });

  webContents.on('did-fail-load', (_event, errorCode, _description, failedUrl, isMainFrame) => {
    if (!isMainFrame || errorCode === ERR_ABORTED) return;
    const retryUrl = isAllowedAppNavigation(failedUrl, appOrigin) ? failedUrl : appOrigin.href;
    void webContents.loadURL(offlinePageUrl(retryUrl));
  });

  installContextMenu(window, {
    canOpenExternal: isSafeExternalUrl,
    openExternal,
  });
}

function createWindow(): BrowserWindow {
  const stateFile = path.join(app.getPath('userData'), 'window-state.json');
  const savedState = loadWindowState(stateFile);
  const displayWorkAreas = screen.getAllDisplays().map((display) => display.workArea);
  const savedBounds = savedState?.bounds;
  const primaryWorkArea = screen.getPrimaryDisplay().workArea;
  const fallbackBounds = {
    width: Math.min(DEFAULT_WINDOW_BOUNDS.width, primaryWorkArea.width),
    height: Math.min(DEFAULT_WINDOW_BOUNDS.height, primaryWorkArea.height),
    x: primaryWorkArea.x + Math.max(0, Math.floor((primaryWorkArea.width - DEFAULT_WINDOW_BOUNDS.width) / 2)),
    y: primaryWorkArea.y + Math.max(0, Math.floor((primaryWorkArea.height - DEFAULT_WINDOW_BOUNDS.height) / 2)),
  };
  const restoredBounds = savedBounds && isWindowVisible(savedBounds, displayWorkAreas) ? savedBounds : fallbackBounds;
  const window = new BrowserWindow({
    ...restoredBounds,
    ...MIN_WINDOW_SIZE,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: WINDOW_BACKGROUND,
    title: 'SigNote',
    webPreferences,
  });
  if (savedState?.maximized) window.maximize();

  let saveBoundsTimer: NodeJS.Timeout | undefined;
  const persistWindowState = (): void => {
    if (window.isDestroyed()) return;
    saveWindowState(stateFile, {
      bounds: window.getNormalBounds(),
      maximized: window.isMaximized(),
    });
  };
  const scheduleWindowStateSave = (): void => {
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
    saveBoundsTimer = setTimeout(persistWindowState, 250);
  };

  window.on('move', scheduleWindowStateSave);
  window.on('resize', scheduleWindowStateSave);
  window.on('maximize', scheduleWindowStateSave);
  window.on('unmaximize', scheduleWindowStateSave);

  secureWindow(window);

  window.once('ready-to-show', () => window.show());
  window.webContents.on('did-start-loading', () => {
    authCallbackQueue.markRendererLoading();
  });
  window.on('closed', () => {
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
    if (mainWindow === window) {
      authCallbackQueue.markRendererLoading();
      mainWindow = null;
    }
  });
  window.on('close', persistWindowState);

  // A failure is already handled by `did-fail-load`.
  window.loadURL(appOrigin.href).catch(() => undefined);
  return window;
}

// App-wide rather than per window, so a second window's first request has it too.
app.userAgentFallback = `${app.userAgentFallback} SigNoteDesktop/${app.getVersion()}`;

if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID);

registerProtocol();

app.on('open-url', (event, rawUrl) => {
  event.preventDefault();
  handleAuthCallback(parseDesktopAuthCallback(rawUrl));
});

const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, commandLine) => {
    handleAuthCallback(findDesktopAuthCallback(commandLine));
    focusMainWindow();
  });

  app.whenReady().then(async () => {
    await configureSession();
    configureIpc();
    mainWindow = createWindow();
    handleAuthCallback(findDesktopAuthCallback(process.argv));

    app.on('activate', () => {
      if (!mainWindow) mainWindow = createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
