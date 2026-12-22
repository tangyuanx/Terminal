import { Channel, invoke } from '@tauri-apps/api/core';
import type { Bootstrap, GroupEdit, Profile, ProfileCatalog, Rule, SecretEdit, Settings, Size, SshEvent, Target, UpdateSnapshot } from './types';

export type HighlightSpan = { text: string; color: string | null };
export type FileRequest = { kind: 'list' | 'mkdir' | 'preview'; path: string }
  | { kind: 'download'; path: string; directory: string | null }
  | { kind: 'delete'; path: string; directory: boolean }
  | { kind: 'save'; path: string; text: string; original: string }
  | { kind: 'upload'; path: string; file: File };
export type FileEntry = { name: string; directory: boolean; size: number };
export type FileResponse = { kind: 'listing'; path: string; entries: FileEntry[] }
  | { kind: 'text'; text: string } | { kind: 'download'; path: string } | { kind: 'done' };
export type ArchivePreview = { text: string; bytes: number; files: number; truncated: boolean };
export type TransferProgress = { transferred: number; total: number };

export interface Bridge {
  initialize(): Promise<Bootstrap>;
  windowAction(action: "drag" | "minimize" | "maximize" | "close"): Promise<void>;
  windowAlwaysOnTop(enabled?: boolean): Promise<boolean>;
  ready(hiddenSmoke?: boolean): Promise<void>;
  saveProfile(profile: Profile, secret: SecretEdit, source?: string): Promise<ProfileCatalog>;
  deleteProfile(id: string): Promise<ProfileCatalog>;
  moveProfile(id: string, from: string, to: string): Promise<boolean>;
  editGroup(edit: GroupEdit): Promise<ProfileCatalog>;
  validateRules(rules: Rule[], lines: string[], enabled: boolean): Promise<HighlightSpan[][]>;
  saveSettings(settings: Settings): Promise<void>;
  connect(id: string, target: Target, size: Size, highlight: boolean, callback: (event: SshEvent) => void): Promise<void>;
  write(id: string, bytes: number[]): Promise<void>;
  resize(id: string, size: Size): Promise<void>;
  highlight(id: string, enabled: boolean): Promise<void>;
  answerSecret(id: string, request: number, value: string): Promise<void>;
  answerPasswordUpdate(id: string, reference: string, save: boolean): Promise<void>;
  discardPasswordUpdates(id: string): Promise<void>;
  answer(id: string, fingerprint: string, accept: boolean): Promise<void>;
  files(id: string, request: FileRequest, progress?: (event: TransferProgress) => void): Promise<FileResponse>;
  chooseDownloadDirectory(): Promise<string | null>;
  archivePreview(id: string): Promise<ArchivePreview | null>;
  archiveExport(id: string, title: string): Promise<string>;
  archiveForget(id: string): Promise<void>;
  close(id: string): Promise<void>;
  updateSnapshot(): Promise<UpdateSnapshot>;
  checkUpdate(manual: boolean): Promise<UpdateSnapshot>;
  downloadUpdate(): Promise<UpdateSnapshot>;
  cancelUpdate(): Promise<UpdateSnapshot>;
  installUpdate(): Promise<UpdateSnapshot>;
  openReleases(): Promise<void>;
  openTerminalUrl(value: string): Promise<void>;
  openLogs(): Promise<void>;
  readClipboard(): Promise<string>;
  writeClipboard(text: string): Promise<void>;
}

export const bridge: Bridge = {
  initialize: () => invoke('initialize'),
  windowAction: action => invoke("window_action", { action }),
  windowAlwaysOnTop: enabled => invoke('window_always_on_top', { enabled: enabled ?? null }),
  ready: async hiddenSmoke => {
    if (hiddenSmoke) {
      const { verifyHiddenTerminal } = await import('./TerminalPane');
      verifyHiddenTerminal();
      const sentinel = new Uint8Array([0, 33, 127, 128, 255]);
      const response = new Uint8Array(await invoke<ArrayBuffer>('smoke_binary', sentinel));
      if (response.length !== sentinel.length || !sentinel.every((byte, index) => response[index] === byte)) {
        throw new Error('二进制 IPC 验证失败');
      }
    }
    await invoke('desktop_ready');
  },
  saveProfile: (profile, secret, source) => invoke('save_profile', { profile, secret, source: source ?? null }),
  deleteProfile: id => invoke('delete_profile', { id }),
  moveProfile: (id, from, to) => invoke('move_profile', { id, from, to }),
  editGroup: edit => invoke('edit_group', { edit }),
  validateRules: (rules, lines, enabled) => invoke('validate_rules', { rules, lines, enabled }),
  saveSettings: settings => invoke('save_settings', { settings }),
  connect: (id, target, size, highlight, callback) => {
    const events = new Channel<SshEvent>(callback);
    if (target.local) return invoke('local_start', { id, shell: target.local, size, events });
    return invoke('ssh_start', {
      id, savedId: target.savedId ?? null, connection: target.savedId ? null : target.connection,
      secret: target.secret ?? null, skipStored: target.skipStored ?? false, size, highlight, events,
    });
  },
  write: (id, bytes) => invoke('ssh_input', { id, bytes }),
  resize: (id, size) => invoke('ssh_resize', { id, size }),
  highlight: (id, enabled) => invoke('ssh_highlight', { id, enabled }),
  answerSecret: (id, request, value) => invoke('ssh_secret', { id, request, value }),
  answerPasswordUpdate: (id, reference, save) => invoke('ssh_password_update', { id, reference, save }),
  discardPasswordUpdates: id => invoke('ssh_discard_password_updates', { id }),
  answer: (id, fingerprint, accept) => invoke('ssh_answer', { id, fingerprint, accept }),
  files: async (id, request, progress) => {
    const channel = () => new Channel(progress ?? (() => undefined));
    if (request.kind === 'upload') {
      const random = crypto.getRandomValues(new Uint8Array(16));
      const transfer = Array.from(random, value => value.toString(16).padStart(2, '0')).join('');
      await invoke('sftp_upload_start', { id, transfer, path: request.path, total: request.file.size, progress: channel() });
      try {
        const block = 256 * 1024;
        for (let offset = 0; offset < request.file.size; offset += block) {
          const bytes = new Uint8Array(await request.file.slice(offset, offset + block).arrayBuffer());
          await invoke('sftp_upload_chunk', bytes, { headers: { 'x-terminal-transfer': transfer } });
        }
      } catch (cause) {
        try { await invoke('sftp_upload_end', { transfer, commit: false }); }
        catch (reason) { throw new Error(`${String(cause)} · ${String(reason)}`); }
        throw cause;
      }
      await invoke('sftp_upload_end', { transfer, commit: true });
      return { kind: 'done' };
    }
    if (request.kind === 'download') {
      const path = await invoke<string>('sftp_download', { id, path: request.path, directory: request.directory, progress: channel() });
      return { kind: 'download', path };
    }
    return invoke('sftp_request', { id, request });
  },
  archivePreview: id => invoke('archive_preview', { id }),
  archiveExport: (id, title) => invoke('archive_export', { id, title }),
  archiveForget: id => invoke('archive_forget', { id }),
  close: id => invoke('ssh_close', { id }),
  updateSnapshot: () => invoke('update_snapshot'),
  checkUpdate: manual => invoke('update_check', { manual }),
  chooseDownloadDirectory: () => invoke('sftp_choose_download_directory'),
  downloadUpdate: () => invoke('update_download'),
  cancelUpdate: () => invoke('update_cancel'),
  installUpdate: () => invoke('update_install'),
  openReleases: () => invoke('open_releases'),
  openTerminalUrl: value => invoke('open_terminal_url', { value }),
  openLogs: () => invoke('open_logs'),
  readClipboard: () => invoke('clipboard_read'),
  writeClipboard: text => invoke('clipboard_write', { text }),
};
