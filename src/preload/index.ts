import { contextBridge, ipcRenderer } from 'electron';

export interface AppInfo {
  dataHome: { dir: string; source: string };
  edgeProfile: string;
  workspace: string;
  versions: Record<'app' | 'electron' | 'chrome' | 'node', string>;
  locale: string;
  platform: string;
  portable: boolean;
}

export interface EdgeStatus {
  launched: boolean;
  ready: boolean;
  signedIn?: boolean;
  port?: number;
  error?: string;
}

export type AgentEvent =
  | { type: 'status'; status: string; message?: string }
  | { type: 'assistant'; step: number; text: string }
  | { type: 'command'; step: number; command: string; analysis: { outside: string[]; dynamic: string[]; insideCount: number } }
  | { type: 'blocked'; step: number; command: string; rule: string }
  | { type: 'result'; step: number; ok: boolean; exitCode: number; errCount: number; elapsedMs: number; output: string }
  | { type: 'answer'; text: string; raw?: boolean }
  | { type: 'custom'; kind: string; title?: string; payload?: unknown; inline?: boolean; plugin?: string }
  | { type: 'error'; message: string }
  | { type: 'done'; steps: number; sends: number };

export interface PluginInfo {
  name: string;
  dir: string;
  version?: string;
  description?: string;
  status: 'active' | 'error';
  error?: string;
  hasRenderer: boolean;
}

export interface ApprovalRequest {
  id: string;
  step: number;
  command: string;
  risk: string;
  rule?: string;
  reason: string;
  outside: string[];
  dynamic: string[];
}

export interface EdgeWindowInfo {
  ok: boolean;
  hwnd?: string;
  pid?: number;
  title?: string;
  minimized?: boolean;
  visible?: boolean;
  rect?: { x: number; y: number; width: number; height: number };
  error?: string;
}

export type EdgeWindowAction = 'snap' | 'hide' | 'show' | 'restore' | 'status';

export interface SessionTask {
  task: string;
  answer?: string;
  at: string;
}

export interface Session {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  url?: string;
  tasks: SessionTask[];
}

const api = {
  getInfo: (): Promise<AppInfo> => ipcRenderer.invoke('app:info'),
  openDataDir: (): Promise<void> => ipcRenderer.invoke('app:open-data-dir'),
  getWorkspace: (): Promise<string> => ipcRenderer.invoke('workspace:get'),
  chooseWorkspace: (): Promise<{ ok: boolean; workspace: string }> => ipcRenderer.invoke('workspace:choose'),
  edgeStatus: (): Promise<EdgeStatus> => ipcRenderer.invoke('edge:status'),
  edgeStart: (): Promise<EdgeStatus> => ipcRenderer.invoke('edge:start'),
  edgeWindow: (action: EdgeWindowAction): Promise<EdgeWindowInfo> =>
    ipcRenderer.invoke('edge:window', { action }),
  pluginList: (): Promise<PluginInfo[]> => ipcRenderer.invoke('plugins:list'),
  pluginReload: (name: string): Promise<{ ok: boolean; info?: PluginInfo; error?: string }> =>
    ipcRenderer.invoke('plugins:reload', name),
  pluginOpenDir: (): Promise<{ ok: boolean; dir?: string }> => ipcRenderer.invoke('plugins:open-dir'),
  pluginRenderers: (): Promise<Record<string, string>> => ipcRenderer.invoke('plugins:renderers'),
  pluginCardPrefs: (): Promise<Record<string, boolean>> => ipcRenderer.invoke('plugins:card-prefs'),
  pluginSetCard: (name: string, enabled: boolean): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('plugins:set-card', { name, enabled }),
  newSession: (): Promise<{ ok: boolean; error?: string; session?: Session }> => ipcRenderer.invoke('session:new'),
  sessionStatus: (): Promise<{ protocolInjected: boolean; running: boolean }> =>
    ipcRenderer.invoke('session:status'),
  sessionsList: (): Promise<Session[]> => ipcRenderer.invoke('sessions:list'),
  sessionsCurrent: (): Promise<Session> => ipcRenderer.invoke('sessions:current'),
  sessionsGet: (id: string): Promise<Session | null> => ipcRenderer.invoke('sessions:get', id),
  onSessionUpdated: (cb: (payload: { session: Session; sessions: Session[] }) => void): (() => void) => {
    const handler = (_evt: unknown, payload: { session: Session; sessions: Session[] }): void => cb(payload);
    ipcRenderer.on('session:updated', handler);
    return () => ipcRenderer.removeListener('session:updated', handler);
  },
  startAgent: (payload: { task: string; policy: 'readonly' | 'workspace' | 'allow'; minIntervalMs: number }) =>
    ipcRenderer.invoke('agent:start', payload),
  stopAgent: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('agent:stop'),
  decide: (id: string, decision: 'once' | 'session' | 'deny'): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('agent:decision', { id, decision }),
  onAgentEvent: (cb: (e: AgentEvent) => void): (() => void) => {
    const handler = (_evt: unknown, payload: AgentEvent): void => cb(payload);
    ipcRenderer.on('agent:event', handler);
    return () => ipcRenderer.removeListener('agent:event', handler);
  },
  onApproval: (cb: (req: ApprovalRequest) => void): (() => void) => {
    const handler = (_evt: unknown, payload: ApprovalRequest): void => cb(payload);
    ipcRenderer.on('agent:approval', handler);
    return () => ipcRenderer.removeListener('agent:approval', handler);
  },
};

contextBridge.exposeInMainWorld('agent', api);

export type AgentApi = typeof api;
