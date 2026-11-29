import path from 'node:path';
import fs from 'node:fs';
import { app, BrowserWindow, dialog, ipcMain, screen, shell } from 'electron';
import { edgeProfileDir, resolveDataHome } from './data-home';
import { ensureEdge, portAlive, readPort } from './edge/launcher';
import { controlEdgeWindow, Place, WindowAction } from './edge/window';
import { controlWindowViaCdp } from './edge/wincontrol';
import { PluginHost, PluginInfo } from './plugins/host';
import { seedExamples } from './plugins/examples';
import { Session, SessionStore } from './sessions';
import { CopilotPage } from './edge/page';
import { AgentEvent, runAgentTask } from './agent/loop';
import { PolicyName } from './agent/policy';
import { ApprovalBroker, ApprovalDecision, ApprovalRequest } from './agent/approval';
import { analyzeCommand, ensureWorkspace, readConfig, resolveWorkspace, writeConfig } from './workspace';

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
/** 上一次找到的 Edge 主窗口句柄：省掉每次重新枚举进程（约 0.3–1s） */
let edgeHwnd: string | undefined;
/** 插件宿主：app ready 之后才有 */
let pluginHost: PluginHost | null = null;
let pluginDir = '';
/** 最近一次事件，插件可以通过 ctx.state.lastEvent 读到 */
let lastEvent: unknown;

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

/** 会话库：一次 Copilot 对话 = 一个 Session，落到 sessions.json */
const sessionStore = new SessionStore(path.join(dataHome.dir, 'sessions.json'));

function sendSessionUpdate(session: Session | null): void {
  if (!session) return;
  mainWindow?.webContents.send('session:updated', { session, sessions: sessionStore.list() });
}

let workspaceRoot: string;
try {
  const defaults = (() => {
    try {
      return app.getPath('documents');
    } catch {
      return dataHome.dir;
    }
  })();
  const ws = resolveWorkspace(process.argv, dataHome.dir, defaults);
  workspaceRoot = ensureWorkspace(ws.root);
  logToFile(`workspace = ${workspaceRoot} (${ws.source})`);
} catch (err) {
  logToFile(`workspace 解析失败，退回数据目录: ${(err as Error).message}`);
  workspaceRoot = ensureWorkspace(dataHome.dir);
}

// 注意：不覆盖 app.setPath('userData')。Chromium 自己的 profile 留在系统默认位置，
// 免得因为目标目录的 ACL 导致渲染进程起不来（那会表现为「窗口不出现」）。
if (!app.requestSingleInstanceLock()) {
  logToFile('另一个实例已在运行，退出');
  app.quit();
} else {
  bootstrap();
}

function bootstrap(): void {
  /**
   * 启动屏。便携版双击后要先解压（这段由打包器自己的 splash 盖住），
   * 然后是 Electron 启动的这一两秒——这里接着弹一个同样尺寸、同样版式的
   * 无边框窗口，视觉上是连续的，不会出现空白窗口。
   */
  const createSplash = (): BrowserWindow => {
    const splash = new BrowserWindow({
      width: 480,
      height: 300,
      frame: false,
      resizable: false,
      movable: true,
      skipTaskbar: true,
      alwaysOnTop: true,
      center: true,
      backgroundColor: '#151517',
      webPreferences: { sandbox: true },
    });
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      html,body{margin:0;height:100%;background:#151517;color:#f9fafb;
        font-family:-apple-system,"Segoe UI","Microsoft YaHei","MS Gothic",sans-serif;
        display:flex;flex-direction:column;align-items:center;justify-content:center;
        border:1px solid #2c2c2e;box-sizing:border-box}
      .logo{width:56px;height:56px;border-radius:2px;background:#f9fafb;color:#101011;
        display:flex;align-items:center;justify-content:center;font-weight:700;font-size:15px;
        animation:pulse 1.4s ease-in-out infinite}
      .title{margin-top:22px;font-size:17px;letter-spacing:.01em}
      .sub{margin-top:8px;font-size:13px;color:#adb2b8}
      .cap{margin-top:26px;font-size:11px;color:#81858c}
      @keyframes pulse{0%,100%{opacity:.55}50%{opacity:1}}
    </style></head><body>
      <div class="logo">M365</div>
      <div class="title">Copilot Desktop Agent</div>
      <div class="sub">正在启动，请稍候…</div>
      <div class="cap">starting up</div>
    </body></html>`;
    void splash.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    return splash;
  };

  let splash: BrowserWindow | null = null;

  const createWindow = (): void => {
    logToFile('createWindow 开始');
    try {
      splash = createSplash();
    } catch (err) {
      logToFile(`启动屏创建失败: ${(err as Error).message}`);
      splash = null;
    }

    mainWindow = new BrowserWindow({
      width: 1100,
      height: 760,
      minWidth: 900,
      minHeight: 600,
      // 先不显示：让启动屏一直顶到界面能画出来为止，别闪一个空窗口
      show: false,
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
      broker.cancelAll();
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

    // 主窗口一能画出来就显示，并收掉启动屏
    mainWindow.once('ready-to-show', () => {
      logToFile('ready-to-show');
      try {
        mainWindow?.show();
      } catch {
        /* ignore */
      }
      try {
        splash?.close();
      } catch {
        /* ignore */
      }
      splash = null;
    });

    // 万一 ready-to-show 不触发，也保证窗口能看见
    setTimeout(() => {
      if (mainWindow && !mainWindow.isVisible()) {
        logToFile('超时兜底：强制显示窗口');
        mainWindow.show();
      }
      try {
        splash?.close();
      } catch {
        /* ignore */
      }
      splash = null;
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
      void initPlugins();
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
  lastEvent = event;
  mainWindow?.webContents.send('agent:event', event);
  // 结论落进会话库，侧栏标题/历史都靠它
  if (event.type === 'answer') sendSessionUpdate(sessionStore.setAnswer(event.text));
  try {
    pluginHost?.dispatch(event);
  } catch (err) {
    logToFile(`分发事件给插件失败: ${(err as Error).message}`);
  }
};

/** 审批 broker：把请求推给界面，等用户点；超时/无窗口按拒绝 */
const broker = new ApprovalBroker((req: ApprovalRequest) => {
  if (!mainWindow) return;
  mainWindow.webContents.send('agent:approval', req);
  mainWindow.show();
  mainWindow.focus();
});

/**
 * 插件初始化：种示例 → 建宿主 → 扫描激活。
 * 失败不影响主流程，只是没有插件。
 */
async function initPlugins(): Promise<void> {
  pluginDir = path.join(dataHome.dir, 'plugins');
  try {
    const seeded = seedExamples(pluginDir);
    if (seeded.length) logToFile(`已写入示例插件: ${seeded.join(', ')}`);
  } catch (err) {
    logToFile(`写入示例插件失败: ${(err as Error).message}`);
  }

  pluginHost = new PluginHost(pluginDir, {
    // 插件的卡片只发给界面，不再回灌给插件自己，免得自激
    emit: (event) => {
      const custom = event as { type?: string; kind?: string; plugin?: string };
      if (custom?.type === 'custom') {
        logToFile(`卡片 → 界面: ${custom.plugin ?? '?'} / ${custom.kind ?? '?'}`);
      }
      mainWindow?.webContents.send('agent:event', event);
    },
    log: (source, message) => logToFile(`plugin/${source}: ${message}`),
    state: () => ({ workspace: workspaceRoot, running, lastEvent }),
  });

  try {
    await pluginHost.loadAll();
  } catch (err) {
    logToFile(`插件加载失败: ${(err as Error).message}`);
  }
  const loaded = pluginHost.list();
  logToFile(`插件就绪: ${loaded.length ? loaded.map((p) => `${p.name}(${p.status})`).join(', ') : '无'}`);
}


function registerIpc(): void {
  ipcMain.handle('app:info', () => ({
    dataHome,
    edgeProfile: profileDir,
    workspace: workspaceRoot,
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

  ipcMain.handle('workspace:get', () => workspaceRoot);

  ipcMain.handle('workspace:choose', async () => {
    const options = {
      title: '选择工作目录',
      defaultPath: workspaceRoot,
      properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>,
    };
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) return { ok: false, workspace: workspaceRoot };
    workspaceRoot = ensureWorkspace(result.filePaths[0]);
    writeConfig(dataHome.dir, { workspace: workspaceRoot });
    logToFile(`workspace 改为 ${workspaceRoot}`);
    return { ok: true, workspace: workspaceRoot };
  });

  ipcMain.handle('app:open-data-dir', async () => shell.openPath(dataHome.dir));

  // ---------------------------------------------------------------- 插件
  ipcMain.handle('plugins:list', (): PluginInfo[] => pluginHost?.list() ?? []);

  ipcMain.handle('plugins:reload', async (_evt, name: string) => {
    if (!pluginHost) return { ok: false, error: '插件系统还没起来' };
    const info = await pluginHost.reload(name);
    if (!info) return { ok: false, error: `没找到插件：${name}` };
    return { ok: info.status === 'active', info, error: info.error };
  });

  ipcMain.handle('plugins:open-dir', async () => {
    if (!pluginDir) return { ok: false };
    await shell.openPath(pluginDir);
    return { ok: true, dir: pluginDir };
  });

  ipcMain.handle('plugins:renderers', (): Record<string, string> => pluginHost?.rendererSources() ?? {});

  ipcMain.handle('plugins:card-prefs', (): Record<string, boolean> => readConfig(dataHome.dir).pluginCards ?? {});

  ipcMain.handle('plugins:set-card', (_evt, payload: { name: string; enabled: boolean }) => {
    const current = readConfig(dataHome.dir).pluginCards ?? {};
    current[payload.name] = payload.enabled;
    writeConfig(dataHome.dir, { pluginCards: current });
    return { ok: true };
  });

  // ---------------------------------------------------------------- 会话
  ipcMain.handle('sessions:list', () => sessionStore.list());
  ipcMain.handle('sessions:current', () => sessionStore.current());
  ipcMain.handle('sessions:get', (_evt, id: string) => sessionStore.get(id) ?? null);

  ipcMain.handle('session:new', async () => {
    if (running) return { ok: false, error: '任务正在跑，先停止再开新会话' };
    const port = readPort(profileDir);
    if (!port || !(await portAlive(port))) return { ok: false, error: '浏览器没连上' };
    try {
      const fresh = await CopilotPage.attach(port);
      try {
        await fresh.newConversation();
      } finally {
        fresh.close();
      }
      const session = sessionStore.startNew();
      logToFile(`已开新会话 ${session.id}（页面导航到 /chat）`);
      sendSessionUpdate(session);
      return { ok: true, session };
    } catch (err) {
      logToFile(`session:new 失败: ${(err as Error).message}`);
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle('session:status', () => ({
    protocolInjected: !!sessionStore.current().protocolInjected,
    running,
  }));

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

  /**
   * Edge 窗口摆位。真内嵌不做（跨进程 SetParent 会碎），这里只搬窗口：
   *   snap    —— 应用占左半边、Edge 占右半边
   *   hide    —— 最小化（启动参数已关掉后台节流，最小化不影响跑）
   *   show    —— 还原
   *
   * 优先走 CDP 的 Browser 域（坐标是 DIP、不用找 HWND）；
   * 拿不到浏览器调试地址时，退回 PowerShell + Win32（坐标要乘缩放比）。
   */
  ipcMain.handle('edge:window', async (_evt, payload: { action: WindowAction }) => {
    const action = payload?.action ?? 'status';

    let dipPlace: Place | undefined;
    let rawPlace: Place | undefined;
    if (action === 'snap') {
      const target = mainWindow?.getBounds();
      const display = target ? screen.getDisplayMatching(target) : screen.getPrimaryDisplay();
      const wa = display.workArea;
      const scale = display.scaleFactor || 1;
      const leftW = Math.round(wa.width * 0.45);
      dipPlace = { x: wa.x + leftW, y: wa.y, width: wa.width - leftW, height: wa.height };
      rawPlace = {
        x: Math.round(dipPlace.x * scale),
        y: Math.round(dipPlace.y * scale),
        width: Math.round(dipPlace.width * scale),
        height: Math.round(dipPlace.height * scale),
      };
      try {
        mainWindow?.setBounds({ x: wa.x, y: wa.y, width: leftW, height: wa.height });
      } catch (err) {
        logToFile(`窗口贴靠：调整自身窗口失败 ${(err as Error).message}`);
      }
    }

    const port = readPort(profileDir);
    if (port && (await portAlive(port))) {
      const viaCdp = await controlWindowViaCdp(port, action, dipPlace);
      if (viaCdp.ok) {
        const b = viaCdp.bounds ?? {};
        return {
          ok: true,
          via: 'cdp' as const,
          minimized: b.windowState === 'minimized',
          visible: b.windowState !== 'minimized',
          rect: { x: b.left ?? 0, y: b.top ?? 0, width: b.width ?? 0, height: b.height ?? 0 },
        };
      }
      logToFile(`edge:window(${action}) 走 CDP 失败，退回 Win32: ${viaCdp.error}`);
    }

    const info = await controlEdgeWindow({ profileDir, action, place: rawPlace, cachedHwnd: edgeHwnd });
    if (info.ok && info.hwnd) edgeHwnd = info.hwnd;
    if (!info.ok) logToFile(`edge:window(${action}) 失败: ${info.error}`);
    return { ...info, via: 'win32' as const };
  });

  ipcMain.handle('agent:start', async (_evt, payload: { task: string; policy: PolicyName; minIntervalMs: number }) => {
    if (running) return { ok: false, error: '已有任务在跑' };
    running = true;
    stopped = false;

    // 任务一开始就记账：即使后面失败/停止，这次请求也留在会话里
    sendSessionUpdate(sessionStore.addTask(payload.task));

    // 任务描述里就点名了工作区外的路径 → 先提示一次（真正写的时候还会再问）
    try {
      const taskPaths = analyzeCommand(payload.task, workspaceRoot);
      if (taskPaths.outside.length) {
        emit({
          type: 'status',
          status: 'note',
          message: `任务里提到了工作区外的路径：${taskPaths.outside.map((h) => h.raw).join('、')}\n工作区是 ${workspaceRoot}，真去写这些位置时会让你确认。`,
        });
      }
    } catch {
      /* 只是提示，失败不影响运行 */
    }

    // Copilot 窗口如果是收起的，粘贴可能会失败 —— 先提醒一句，别等报错才猜
    try {
      const p0 = readPort(profileDir);
      if (p0 && (await portAlive(p0))) {
        const w = await controlWindowViaCdp(p0, 'status');
        if (w.ok && w.bounds?.windowState === 'minimized') {
          emit({
            type: 'status',
            status: 'note',
            message: 'Copilot 窗口现在是收起的。如果发送失败，点「显示 Copilot」再重试一次。',
          });
        }
      }
    } catch {
      /* ignore */
    }

    try {
      const port = readPort(profileDir);
      if (!port || !(await portAlive(port))) throw new Error('Edge 未启动，请先点「启动浏览器」');
      page = await CopilotPage.attach(port, { minIntervalMs: payload.minIntervalMs });
      if (!(await page.ready())) throw new Error('页面还没就绪：请在 Edge 里登录 Microsoft 365');

      await runAgentTask(
        {
          emit,
          isStopped: () => stopped,
          log: (m) => logToFile(m),
          approve: (payload, key) => broker.request(payload, key),
        },
        page,
        {
          task: payload.task,
          policy: payload.policy,
          minIntervalMs: payload.minIntervalMs,
          maxSteps: 6,
          timeoutMs: 60000,
          workspace: workspaceRoot,
          injectProtocol: !sessionStore.current().protocolInjected,
          // 协议送进去了就落盘（哪怕任务随后失败），避免同一会话重复注入
          onProtocolInjected: () => {
            sessionStore.markProtocol();
            sendSessionUpdate(sessionStore.current());
          },
        },
      );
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
    broker.cancelAll();
    return { ok: true };
  });

  ipcMain.handle('agent:decision', (_evt, payload: { id: string; decision: ApprovalDecision }) => {
    const ok = broker.resolve(payload.id, payload.decision);
    return { ok };
  });
}
