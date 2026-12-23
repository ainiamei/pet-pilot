import { app, BrowserWindow, Menu } from 'electron';
import { homedir } from 'node:os';
import path from 'node:path';
import { Ledger } from './ledger';
import { openManager } from './window';

app.setName('Intovo License Manager');
if (process.platform === 'win32') app.setAppUserModelId('com.intovo.license-manager');
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let window: BrowserWindow | undefined;
  const show = () => {
    if (!window || window.isDestroyed())
      window = openManager(new Ledger(path.join(homedir(), '.petpilot-issuer')), __dirname);
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  };
  app.on('second-instance', () => {
    if (app.isReady()) show();
  });
  app.on('window-all-closed', () => app.quit());
  void app.whenReady().then(() => {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
        { role: 'fileMenu' },
        { role: 'editMenu' },
        { role: 'windowMenu' }
      ])
    );
    show();
  });
}
