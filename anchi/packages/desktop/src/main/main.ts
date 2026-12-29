import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homeLayout, sanitizeLine } from '@anchi/core';
import { autostartFile, DaemonClient } from '@anchi/daemon/client';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  type IpcMainInvokeEvent,
  nativeImage,
  session,
  shell,
} from 'electron';
import { type Confirmation, externalUrl } from './bridge.ts';
import { Connection } from './connection.ts';
import { adoptLoginPath } from './env.ts';
import { switchLoginStartup } from './startup.ts';
import { ReleaseUpdates } from './updates.ts';
import { LOCAL_UPGRADE, runScript, Upgrade } from './upgrade.ts';
import type { DaemonStatus, SetupStatus } from '@anchi/protocol';
import { type ServerState, SIGN_IN } from '../shared.ts';

// Embedded by the build: the desktop's version is independent of the connected daemon.
declare const ANCHI_DESKTOP_VERSION: string;
const layout = homeLayout();

// Run as `electron dist/main.cjs`, the app would be called Electron and share that generic
// profile; ~/…/Anchi belongs to the retired 0.1 app. A --user-data-dir (checks) wins.
app.setName('Anchi');
if (!app.commandLine.hasSwitch('user-data-dir')) {
  app.setPath('userData', join(app.getPath('appData'), 'Anchi Desktop'));
}
const icon = join(__dirname, 'icon.png');
let window: BrowserWindow | undefined;
const updates = new ReleaseUpdates({
  currentVersion: ANCHI_DESKTOP_VERSION,
  changed: (update) => {
    window?.webContents.send('anchi:update', update);
    publishServer();
  },
});
const connection = new Connection({
  open: async () => {
    const client = await open();
    const daemon = (await client.call('daemon.status').catch(() => undefined)) as
      DaemonStatus | undefined;
    return {
      daemon,
      read: (method, params) => client.call(method, params),
      on: (name, listener) => {
        client.on(name, listener);
      },
      onClose: (listener) => {
        client.onClose(listener);
      },
      close: () => client.close(),
    };
  },
  changed: () => publishServer(),
  notify: (name, params) => window?.webContents.send('anchi:notify', name, params),
});

/** The connection's state with what the app adds: an upgrade it can offer, one in progress. */
function serverState(): ServerState {
  const newer = upgrade.newer(connection.state);
  return {
    ...connection.state,
    ...(newer ? { newer } : {}),
    ...(upgrade.busy ? { upgrading: true } : {}),
  };
}

function publishServer() {
  window?.webContents.send('anchi:server', serverState());
}

const upgrade = new Upgrade({
  state: () => connection.state,
  latest: () => updates.latest,
  lease: () => connection.lease(),
  confirm,
  run: () =>
    runScript('sh', ['-c', LOCAL_UPGRADE, 'sh', process.env.ANCHI_CLI ?? 'anchi'], 'Upgrade'),
  reconnect: () => connection.connect(),
  wait: (ready) =>
    new Promise((resolve, reject) => {
      const started = Date.now();
      const poll = setInterval(() => {
        if (ready(connection.state)) {
          clearInterval(poll);
          resolve(connection.state);
        } else if (Date.now() - started > 180_000) {
          clearInterval(poll);
          reject(new Error('the upgraded daemon did not come back within three minutes'));
        }
      }, 1000);
    }),
  changed: () => publishServer(),
});

/**
 * The CLI that starts a local daemon: the checkout's (set by scripts/anchi-desktop) or PATH's,
 * which for the packaged app includes the installer's directories.
 */
function startLocalDaemon(): Promise<void> {
  return new Promise((resolve, reject) => {
    const cli = process.env.ANCHI_CLI ?? 'anchi';
    const child = spawn(cli, ['--server', 'local', 'daemon', 'start'], { stdio: 'ignore' });
    child.on('error', () =>
      reject(
        new Error(
          `cannot start the local daemon: ${cli} not found. Install the Anchi CLI (curl -fsSL https://anchi.elseward.xyz/install.sh | sh)`,
        ),
      ),
    );
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`${cli} daemon start exited with ${code}`)),
    );
  });
}

async function open(): Promise<DaemonClient> {
  if (process.platform === 'win32') throw new Error('Anchi does not run on Windows');
  try {
    return await DaemonClient.connect(layout.socketFile);
  } catch {
    await startLocalDaemon();
    return DaemonClient.connect(layout.socketFile);
  }
}

/** Only the app's own page talks to the main process. */
function fromApp(event: IpcMainInvokeEvent) {
  if (!window || event.sender !== window.webContents) throw new Error('unknown sender');
}

ipcMain.handle('anchi:call', (event, method: unknown, params: unknown) => {
  fromApp(event);
  return connection.call(method, params, confirm);
});

async function confirm(question: Confirmation): Promise<boolean> {
  const options = {
    type: 'warning' as const,
    message: question.message,
    detail: question.detail,
    buttons: ['Cancel', question.button],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  const { response } = window
    ? await dialog.showMessageBox(window, options)
    : await dialog.showMessageBox(options);
  return response === 1;
}
/**
 * A skill folder on this computer, chosen in a native picker: the window never names a host path.
 */
ipcMain.handle('anchi:addSkillFolder', async (event) => {
  fromApp(event);
  const lease = connection.lease();
  const options = { title: 'Add a skill folder', properties: ['openDirectory' as const] };
  const picked = window
    ? await dialog.showOpenDialog(window, options)
    : await dialog.showOpenDialog(options);
  if (picked.canceled || !picked.filePaths[0]) return null;
  return lease.read('skills.add', { source: picked.filePaths[0] });
});
/**
 * A Google OAuth client JSON, chosen in a native picker and read here: the window never names a
 * host path. Its contents go to the daemon.
 */
ipcMain.handle('anchi:importGoogleClient', async (event) => {
  fromApp(event);
  const lease = connection.lease();
  const options = {
    title: 'Choose the Google OAuth client JSON',
    properties: ['openFile' as const],
    filters: [{ name: 'OAuth client', extensions: ['json'] }],
  };
  const picked = window
    ? await dialog.showOpenDialog(window, options)
    : await dialog.showOpenDialog(options);
  const path = picked.filePaths[0];
  if (picked.canceled || !path) return false;
  if ((await stat(path)).size > 16_384) throw new Error('that file is too large for a client JSON');
  await lease.read('services.googleClient', { json: await readFile(path, 'utf8') });
  return true;
});
ipcMain.handle('anchi:server', (event) => {
  fromApp(event);
  return serverState();
});
ipcMain.handle('anchi:reconnect', async (event) => {
  fromApp(event);
  if (upgrade.busy) throw new Error('an upgrade is running');
  if (connection.state.status === 'error') await connection.connect();
});
ipcMain.handle('anchi:upgrade', async (event) => {
  fromApp(event);
  const upgraded = await upgrade.upgrade();
  // `anchi update` replaced the installed app too; this window still runs the old one.
  if (upgraded && app.isPackaged) {
    const { response } = await dialog.showMessageBox({
      type: 'info',
      message: 'Reopen Anchi to use the new version',
      detail: 'The daemon is upgraded. The app you are using is still the old one.',
      buttons: ['Later', 'Reopen now'],
      defaultId: 1,
      cancelId: 0,
      noLink: true,
    });
    if (response === 1) {
      app.relaunch();
      app.exit(0);
    }
  }
  return upgraded;
});
ipcMain.handle('anchi:openExternal', async (event, url: unknown) => {
  fromApp(event);
  const href = externalUrl(url);
  if (href) await shell.openExternal(href);
});
ipcMain.handle('anchi:update', (event) => {
  fromApp(event);
  return updates.available;
});
/**
 * Whether the daemon starts at login on this computer, and switching it. The CLI installs or
 * removes the login item, as `anchi daemon install` does; the window only asks for on or off,
 * and either way is confirmed here, because removing it stops a daemon that login started.
 */
ipcMain.handle('anchi:loginStartup', (event) => {
  fromApp(event);
  return process.platform !== 'win32' && existsSync(autostartFile());
});
ipcMain.handle('anchi:setLoginStartup', (event, on: unknown) => {
  fromApp(event);
  return switchLoginStartup(on, {
    platform: process.platform,
    installed: () => existsSync(autostartFile()),
    confirm,
    run: (args) =>
      new Promise<void>((resolve, reject) => {
        const cli = process.env.ANCHI_CLI ?? 'anchi';
        const child = spawn(cli, args, { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (d: Buffer) => {
          stderr = (stderr + d.toString('utf8')).slice(-2000);
        });
        child.on('error', () => reject(new Error(`${cli} not found`)));
        child.on('close', (code) =>
          code === 0
            ? resolve()
            : reject(new Error(sanitizeLine(stderr.trim() || `${cli} daemon exited with ${code}`))),
        );
      }),
  });
});
ipcMain.handle('anchi:copyUpdateCommand', (event) => {
  fromApp(event);
  clipboard.writeText('anchi update');
});
/** The command that is copied comes from the daemon, not from the window. */
ipcMain.handle('anchi:copyAwsLogin', async (event) => {
  fromApp(event);
  const status = (await connection.call('setup.status', undefined, confirm)) as SetupStatus;
  const command = status.connectors.find((c) => c.id === 'aws')?.loginEnded?.command;
  if (!command) throw new Error('the AWS login is back');
  clipboard.writeText(sanitizeLine(command));
});
ipcMain.handle('anchi:copySandboxLogin', (event, backend: unknown) => {
  fromApp(event);
  if (backend !== 'sbx' && backend !== 'instabox') throw new Error('unknown sandbox backend');
  clipboard.writeText(SIGN_IN[backend]);
});

function createWindow() {
  window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    title: 'Anchi',
    // X11 drops a window icon this large (the 1024 px dock image): give windows a small copy.
    icon: nativeImage.createFromPath(icon).resize({ width: 128 }),
    backgroundColor: '#F1EEE6',
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
    },
  });
  // The page never leaves the app: links open in the browser through anchi:openExternal.
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.on('closed', () => (window = undefined));
  void window.loadFile(join(__dirname, 'renderer/index.html'));
}

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, done) => done(false));
  app.dock?.setIcon(icon);
  createWindow();
  updates.start();
  if (app.isPackaged) await adoptLoginPath();
  void connection.connect();
  app.on('activate', () => {
    if (!BrowserWindow.getAllWindows().length) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', () => {
  updates.stop();
  connection.close();
});
