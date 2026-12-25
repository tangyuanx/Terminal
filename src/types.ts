export type Auth = 'password' | 'key' | 'agent';
export interface Connection {
  name: string;
  host: string;
  port: number;
  username: string;
  auth: Auth;
  keyPath: string;
  jumpProfile?: string;
}
export interface Profile extends Connection {
  id: string;
  group: string;
  hasSecret: boolean;
}
export interface ProfileCatalog {
  groups: string[];
  profiles: Profile[];
}
export type GroupEdit = { action: 'create' | 'delete'; name: string } | { action: 'rename'; from: string; name: string };
export type SecretEdit = { action: 'keep' | 'clear' } | { action: 'replace'; value: string };
export type LocalShell = 'powershell' | 'wsl' | 'gitBash';
export type Target = { connection: Connection; savedId?: string; secret?: string; skipStored?: boolean; local?: LocalShell };

export type Rule = { name?: string; enabled: boolean; pattern: string; regex: boolean; caseSensitive?: boolean; color: string; scope: 'word' | 'line' };
export type Settings = {
  logs: { enabled: boolean; stripAnsi: boolean; timestamps: boolean; rotateMb: number; directory: string };
  highlight: boolean;
  rules: Rule[];
  fontSize: number;
  defaultLocalShell: LocalShell;
};
export interface Size { cols: number; rows: number }
export type HostKey = { type: 'hostKey'; host: string; algorithm: string; fingerprint: string };
export type SecretRequest = { type: 'secretRequired'; host: string; username: string; key: boolean; request: number };
export type PasswordOffer = { reference: string; name: string; jump: boolean };
export type SshEvent = HostKey | SecretRequest | { type: 'connected' } | { type: 'output'; bytes: number[] }
  | { type: 'passwordUpdate'; offer: PasswordOffer }
  | { type: 'rtt'; milliseconds: number } | { type: 'exit'; code: number }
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
export interface Bootstrap extends ProfileCatalog {
  settings: Settings;
  persistentSecrets: boolean;
  hiddenSmoke?: boolean;
  directoryPickerAvailable: boolean;
  update: UpdateSnapshot;
}
