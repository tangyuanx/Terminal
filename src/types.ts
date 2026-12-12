export type Auth = 'password' | 'key';
export interface Connection {
  name: string;
  host: string;
  port: number;
  username: string;
  auth: Auth;
  keyPath: string;
}
export interface Profile extends Connection {
  id: string;
  group: string;
  hasSecret: boolean;
}
export type SecretEdit = { action: 'keep' | 'clear' } | { action: 'replace'; value: string };
export type Target = { connection: Connection; savedId?: string; secret?: string };

export type Rule = { enabled: boolean; pattern: string; regex: boolean; color: string; scope: 'word' | 'line' };
export type Settings = {
  logs: { enabled: boolean; stripAnsi: boolean; timestamps: boolean; rotateMb: number; directory: string };
  highlight: boolean;
  rules: Rule[];
  fontSize: number;
};
export interface Size { cols: number; rows: number }
export type HostKey = { type: 'hostKey'; host: string; algorithm: string; fingerprint: string };
export type SshEvent = HostKey | { type: 'connected' } | { type: 'output'; bytes: number[] }
  | { type: 'warning'; message: string } | { type: 'closed'; message: string; error: boolean };

export type UpdatePhase = 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'error';
export interface UpdateSnapshot {
  phase: UpdatePhase;
  current: string;
  version: string | null;
  notes: string;
  transferred: number;
  total: number | null;
  error: string | null;
  stage: 'check' | 'download' | 'install' | null;
  available: boolean;
  information: string | null;
  releases: string | null;
}
export interface Bootstrap {
  profiles: Profile[];
  settings: Settings;
  persistentSecrets: boolean;
  update: UpdateSnapshot;
}
