import { BrowserWindow, clipboard, dialog, ipcMain } from 'electron';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isObject, Ledger, ManagerError } from './ledger';
import type { Reply } from './shared';

async function save(win: BrowserWindow, extension: 'intovo' | 'xlsx', data: string | Buffer) {
  const type = extension === 'intovo' ? '撤销名单' : '授权台账';
  const selected = await dialog.showSaveDialog(win, {
    title: '导出' + type,
    defaultPath: 'Intovo-' + type + '-' + new Date().toISOString().slice(0, 10) + '.' + extension,
    filters: [{ name: type, extensions: [extension] }]
  });
  if (selected.canceled || !selected.filePath) return false;
  if (!selected.filePath.toLowerCase().endsWith('.' + extension))
    throw new ManagerError('请保留 .' + extension + ' 文件扩展名。');
  try {
    await writeFile(selected.filePath, data, { flag: 'wx', mode: 0o600 });
  } catch {
    throw new ManagerError('文件同名或无法写入，请选择新的文件名和可写入的目录。');
  }
  return true;
}

async function handle(win: BrowserWindow, ledger: Ledger, request: unknown): Promise<Reply> {
  if (!isObject(request)) throw new ManagerError('请求格式错误。');
  let message: string | undefined;
  let created: string[] | undefined;
  let cancelled = false;
  if (request.action !== 'list' && request.action !== 'key') ledger.ensureCurrent(request.revision);
  switch (request.action) {
    case 'list':
      break;
    case 'key': {
      const selected = await dialog.showOpenDialog(win, {
        title: '选择 Intovo 签发私钥（仅本次使用）',
        properties: ['openFile', 'showHiddenFiles'],
        filters: [{ name: '私钥 PEM', extensions: ['pem'] }]
      });
      if (selected.canceled || !selected.filePaths.length) cancelled = true;
      else {
        ledger.useKey(selected.filePaths[0]);
        message = '已核对签发密钥，仅本次打开期间使用。';
      }
      break;
    }
    case 'issue':
      created = ledger.issue(request.input);
      break;
    case 'renew':
      created = ledger.renew(request.id, request.term);
      break;
    case 'revoke':
      ledger.revoke(request.id);
      message = '已标记撤销，请导出名单并交给客户机导入。';
      break;
    case 'update':
      ledger.update(request.id, request.customer);
      message = '客户资料已保存。';
      break;
    case 'copy':
      clipboard.writeText(ledger.code(request.id));
      message = '已复制完整激活码，可在 Intovo 中粘贴。';
      break;
    case 'export': {
      const data = await ledger.workbook(request.ids, request.withCodes === true);
      cancelled = !(await save(win, 'xlsx', data));
      if (!cancelled) message = '已导出 Excel 文件。';
      break;
    }
    case 'exportRevocations':
      cancelled = !(await save(win, 'intovo', ledger.revocations()));
      if (!cancelled) message = '已导出签名名单，请在客户端的激活窗口或设置中导入。';
      break;
    default:
      throw new ManagerError('不支持的请求。');
  }
  return { ok: true, snapshot: ledger.snapshot(), message, created, cancelled };
}

export function openManager(ledger: Ledger, directory: string, show = true) {
  const url = pathToFileURL(path.join(directory, 'index.html')).href;
  const win = new BrowserWindow({
    title: 'Intovo License Manager',
    width: 1210,
    height: 800,
    minWidth: 720,
    minHeight: 594,
    backgroundColor: '#ffffff',
    show,
    autoHideMenuBar: true,
    icon: path.join(directory, 'icon.png'),
    webPreferences: {
      preload: path.join(directory, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      devTools: false
    }
  });
  const channel = 'intovo-issuer:request';
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_wc, _type, respond) => respond(false));
  let busy = false;
  ipcMain.handle(channel, async (event, request: unknown): Promise<Reply> => {
    if (
      win.isDestroyed() ||
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame ||
      event.senderFrame.url !== url
    )
      return { ok: false, message: '请求来源不匹配。' };
    if (busy) return { ok: false, message: '上一项操作还在处理中。' };
    busy = true;
    try {
      return await handle(win, ledger, request);
    } catch (error) {
      return {
        ok: false,
        message:
          error instanceof ManagerError
            ? error.message
            : '授权台账无法读写。请检查管理员目录和备份，刷新后核对签发记录。'
      };
    } finally {
      busy = false;
    }
  });
  win.once('closed', () => ipcMain.removeHandler(channel));
  void win.loadURL(url);
  return win;
}
