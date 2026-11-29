export type AgentEvent =
  | { type: 'status'; status: string; message?: string }
  | { type: 'assistant'; step: number; text: string }
  | { type: 'command'; step: number; command: string; analysis?: { outside: string[]; dynamic: string[]; insideCount: number } }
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

export type EdgeWindowAction = 'snap' | 'hide' | 'show' | 'restore' | 'status';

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

export interface AgentApi {
  getInfo(): Promise<{
    dataHome: { dir: string; source: string };
    edgeProfile: string;
    workspace: string;
    versions: Record<string, string>;
    locale: string;
    platform: string;
    portable: boolean;
  }>;
  openDataDir(): Promise<void>;
  getWorkspace(): Promise<string>;
  chooseWorkspace(): Promise<{ ok: boolean; workspace: string }>;
  edgeStatus(): Promise<{ launched: boolean; ready: boolean; signedIn?: boolean; port?: number }>;
  edgeStart(): Promise<{ ok?: boolean; launched?: boolean; ready?: boolean; signedIn?: boolean; port?: number; error?: string }>;
  edgeWindow(action: EdgeWindowAction): Promise<EdgeWindowInfo>;
  pluginList(): Promise<PluginInfo[]>;
  pluginReload(name: string): Promise<{ ok: boolean; info?: PluginInfo; error?: string }>;
  pluginOpenDir(): Promise<{ ok: boolean; dir?: string }>;
  pluginRenderers(): Promise<Record<string, string>>;
  pluginCardPrefs(): Promise<Record<string, boolean>>;
  pluginSetCard(name: string, enabled: boolean): Promise<{ ok: boolean }>;
  newSession(): Promise<{ ok: boolean; error?: string; session?: Session }>;
  sessionStatus(): Promise<{ protocolInjected: boolean; running: boolean }>;
  sessionsList(): Promise<Session[]>;
  sessionsCurrent(): Promise<Session>;
  sessionsGet(id: string): Promise<Session | null>;
  onSessionUpdated(cb: (payload: { session: Session; sessions: Session[] }) => void): () => void;
  startAgent(payload: { task: string; policy: 'readonly' | 'workspace' | 'allow'; minIntervalMs: number }): Promise<{ ok: boolean; error?: string }>;
  stopAgent(): Promise<{ ok: boolean }>;
  decide(id: string, decision: 'once' | 'session' | 'deny'): Promise<{ ok: boolean }>;
  onAgentEvent(cb: (event: AgentEvent) => void): () => void;
  onApproval(cb: (req: ApprovalRequest) => void): () => void;
}

declare global {
  interface Window {
    agent: AgentApi;
  }
}

export {};
