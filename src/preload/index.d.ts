export type AgentEvent =
  | { type: 'status'; status: string; message?: string }
  | { type: 'assistant'; step: number; text: string }
  | { type: 'command'; step: number; command: string; analysis?: { outside: string[]; dynamic: string[]; insideCount: number } }
  | { type: 'blocked'; step: number; command: string; rule: string }
  | { type: 'result'; step: number; ok: boolean; exitCode: number; errCount: number; elapsedMs: number; output: string }
  | { type: 'answer'; text: string; raw?: boolean }
  | { type: 'error'; message: string }
  | { type: 'done'; steps: number; sends: number };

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
