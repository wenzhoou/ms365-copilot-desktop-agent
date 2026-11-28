import path from 'node:path';
import fs from 'node:fs';
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { edgeProfileDir, resolveDataHome } from './data-home';
import { ensureEdge, portAlive, readPort } from './edge/launcher';
import { CopilotPage } from './edge/page';
import { AgentEvent, runAgentTask } from './agent/loop';
import { PolicyName } from './agent/policy';

// ---------------------------------------------------------------- 启动日志
// 打包后的 GUI 程序没有控制台，出错就「什么都不显示」。
// 所以第一件事是把每一步写进文件，任何异常都要弹框。
const fallbackLogDir = path.join(process.env.LOCALAPPDATA ?? process.env.TEMP ?? '.', 'Ms365DesktopAgent');
let logFile = path.join(fallbackLogDir, 'startup.log');

function logToFile(message: string): void {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${message}\n`, 'utf8');
  } catch {
    /* 日志都写不了就放弃 */
  }
}

function fatal(stage: string, err: unknown): void {
  const detail = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
  logToFile(`FATAL @ ${stage}: ${detail}`);
  try {
    dialog.showErrorBox(`启动失败（${stage}）`, `${detail}\n\n日志：${logFile}`);
  } catch {
    /* dialog 在 ready 之前可能不可用 */
  }
}

process.on('uncaughtException', (err) => fatal('uncaughtException', err));
process.on('unhandledRejection', (err) => fatal('unhandledRejection', err));

logToFile(`==== app start, argv=${process.argv.join(' ')} ====`);

let mainWindow: BrowserWindow | null = null;
let stopped = false;
let running = false;
let page: CopilotPage | null = null;

let dataHome: ReturnType<typeof resolveDataHome>;
try {
  dataHome = resolveDataHome();
  logFile = path.join(dataHome.dir, 'logs', 'startup.log');
  logToFile(`dataHome = ${dataHome.dir} (${dataHome.source})`);
} catch (err) {
  fatal('resolveDataHome', err);
  dataHome = { dir: fallbackLogDir, source: 'userdata' };
}

const profileDir = edgeProfileDir(dataHome);

// 注意：不覆盖 app.setPath('userData')。Chromium 自己的 profile 留在系统默认位置，
// 免得因为目标目录的 ACL 导致渲染进程起不来（那会表现为「窗口不出现」）。
if (!app.requestSingleInstanceLock()) {
  logToFile('另一个实例已在运行，退出');
  app.quit();
} else {
  bootstrap();
}

function bootstrap(): void {
  const createWindow = (): void => {
    logToFile('createWindow 开始');
    mainWindow = new BrowserWindow({
      width: 1100,
      height: 760,
      minWidth: 900,
      minHeight: 600,
      show: true,
      autoHideMenuBar: true,
      backgroundColor: '#0f1216',
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
      logToFile(`did-fail-load ${code} ${desc} ${url}`);
      fatal('页面加载失败', `${desc} (${code}) ${url}`);
    });
    mainWindow.webContents.on('render-process-gone', (_e, details) => {
      logToFile(`render-process-gone ${JSON.stringify(details)}`);
    });
    mainWindow.webContents.on('preload-error', (_e, preloadPath, error) => {
      logToFile(`preload-error ${preloadPath} ${error?.message}`);
    });
    mainWindow.on('closed', () => {
      mainWindow = null;
    });

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      void shell.openExternal(url);
      return { action: 'deny' };
    });

    const rendererUrl = process.env.ELECTRON_RENDERER_URL;
    if (rendererUrl) {
      logToFile(`loadURL ${rendererUrl}`);
      void mainWindow.loadURL(rendererUrl);
    } else {
      const file = path.join(__dirname, '../renderer/index.html');
      logToFile(`loadFile ${file} exists=${fs.existsSync(file)}`);
      void mainWindow.loadFile(file);
    }

    // 万一 ready-to-show 不触发，也保证窗口能看见
    setTimeout(() => {
      if (mainWindow && !mainWindow.isVisible()) {
        logToFile('超时兜底：强制显示窗口');
        mainWindow.show();
      }
    }, 2000);
  };

  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app
    .whenReady()
    .then(() => {
      logToFile('app ready');
      try {
        registerIpc();
      } catch (err) {
        fatal('registerIpc', err);
      }
      createWindow();
    })
    .catch((err) => fatal('whenReady', err));

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

const emit = (event: AgentEvent): void => {
  mainWindow?.webContents.send('agent:event', event);
};

function registerIpc(): void {
  ipcMain.handle('app:info', () => ({
    dataHome,
    edgeProfile: profileDir,
    versions: {
      app: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
    },
    locale: app.getLocale(),
    platform: process.platform,
    portable: dataHome.source === 'portable',
  }));

  ipcMain.handle('app:open-data-dir', async () => shell.openPath(dataHome.dir));

  ipcMain.handle('edge:status', async () => {
    const port = readPort(profileDir);
    if (!port || !(await portAlive(port))) return { launched: false, ready: false };
    let signedIn = false;
    try {
      const p = await CopilotPage.attach(port);
      signedIn = await p.ready();
      p.close();
    } catch {
      signedIn = false;
    }
    return { launched: true, ready: true, signedIn, port };
  });

  ipcMain.handle('edge:start', async () => {
    emit({ type: 'status', status: 'starting', message: '正在启动 Edge…' });
    try {
      const handle = await ensureEdge(profileDir);
      const p = await CopilotPage.attach(handle.port);
      const signedIn = await p.ready();
      p.close();
      return { ok: true, ...handle, signedIn };
    } catch (err) {
      logToFile(`edge:start 失败: ${(err as Error).message}`);
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle('agent:start', async (_evt, payload: { task: string; policy: PolicyName; minIntervalMs: number }) => {
    if (running) return { ok: false, error: '已有任务在跑' };
    running = true;
    stopped = false;

    try {
      const port = readPort(profileDir);
      if (!port || !(await portAlive(port))) throw new Error('Edge 未启动，请先点「启动浏览器」');
      page = await CopilotPage.attach(port, { minIntervalMs: payload.minIntervalMs });
      if (!(await page.ready())) throw new Error('页面还没就绪：请在 Edge 里登录 Microsoft 365');

      await runAgentTask({ emit, isStopped: () => stopped }, page, {
        task: payload.task,
        policy: payload.policy,
        minIntervalMs: payload.minIntervalMs,
        maxSteps: 6,
        timeoutMs: 60000,
      });
      return { ok: true };
    } catch (err) {
      const message = (err as Error).message;
      logToFile(`agent:start 失败: ${message}`);
      if (message.includes('停止')) emit({ type: 'status', status: 'stopped', message });
      else emit({ type: 'error', message });
      return { ok: false, error: message };
    } finally {
      running = false;
      try {
        page?.close();
      } catch {
        /* ignore */
      }
      page = null;
    }
  });

  ipcMain.handle('agent:stop', () => {
    stopped = true;
    return { ok: true };
  });
}
