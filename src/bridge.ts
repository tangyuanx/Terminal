import { Channel, invoke } from '@tauri-apps/api/core';
import type { Bootstrap, Profile, SecretEdit, Settings, Size, SshEvent, Target, UpdateSnapshot } from './types';

export interface Bridge {
  initialize(): Promise<Bootstrap>;
  ready(): Promise<void>;
  saveProfile(profile: Profile, secret: SecretEdit, source?: string): Promise<Profile[]>;
  deleteProfile(id: string): Promise<Profile[]>;
  saveSettings(settings: Settings): Promise<void>;
  connect(id: string, target: Target, size: Size, highlight: boolean, callback: (event: SshEvent) => void): Promise<void>;
  write(id: string, bytes: number[]): Promise<void>;
  resize(id: string, size: Size): Promise<void>;
  highlight(id: string, enabled: boolean): Promise<void>;
  answer(id: string, fingerprint: string, accept: boolean): Promise<void>;
  close(id: string): Promise<void>;
  updateSnapshot(): Promise<UpdateSnapshot>;
  checkUpdate(manual: boolean): Promise<UpdateSnapshot>;
  downloadUpdate(): Promise<UpdateSnapshot>;
  cancelUpdate(): Promise<UpdateSnapshot>;
  installUpdate(): Promise<UpdateSnapshot>;
  openReleases(): Promise<void>;
  openLogs(): Promise<void>;
  readClipboard(): Promise<string>;
  writeClipboard(text: string): Promise<void>;
}

export const bridge: Bridge = {
  initialize: () => invoke('initialize'),
  ready: () => invoke('desktop_ready'),
  saveProfile: (profile, secret, source) => invoke('save_profile', { profile, secret, source: source ?? null }),
  deleteProfile: id => invoke('delete_profile', { id }),
  saveSettings: settings => invoke('save_settings', { settings }),
  connect: (id, target, size, highlight, callback) => {
    const events = new Channel<SshEvent>(callback);
    return invoke('ssh_start', {
      id, savedId: target.savedId ?? null, connection: target.savedId ? null : target.connection,
      secret: target.secret ?? null, size, highlight, events,
    });
  },
  write: (id, bytes) => invoke('ssh_input', { id, bytes }),
  resize: (id, size) => invoke('ssh_resize', { id, size }),
  highlight: (id, enabled) => invoke('ssh_highlight', { id, enabled }),
  answer: (id, fingerprint, accept) => invoke('ssh_answer', { id, fingerprint, accept }),
  close: id => invoke('ssh_close', { id }),
  updateSnapshot: () => invoke('update_snapshot'),
  checkUpdate: manual => invoke('update_check', { manual }),
  downloadUpdate: () => invoke('update_download'),
  cancelUpdate: () => invoke('update_cancel'),
  installUpdate: () => invoke('update_install'),
  openReleases: () => invoke('open_releases'),
  openLogs: () => invoke('open_logs'),
  readClipboard: () => invoke('clipboard_read'),
  writeClipboard: text => invoke('clipboard_write', { text }),
};
