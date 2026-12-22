import type { Bridge, FileRequest, TransferProgress } from './bridge';
import type { HostKey, PasswordOffer, SecretRequest, Size, SshEvent, Target } from './types';

type PaneStatus = 'empty' | 'connecting' | 'connected' | 'closed' | 'error';
interface PaneSnapshot {
  status: PaneStatus;
  target?: Target;
  hostKey?: HostKey;
  secretRequest?: SecretRequest;
  passwordOffers?: PasswordOffer[];
  message?: string;
  highlight: boolean;
  size?: Size;
  cwd?: string;
  rtt?: number;
  exit?: number;
  unreadAlert?: boolean;
  alerts?: { errors: number; warnings: number };
  filter?: boolean;
}

const utf8 = new TextEncoder();
const inputLimit = 8 * 1024;

export function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export class Pane {
  readonly id = newId();
  private state: PaneSnapshot = { status: 'empty', highlight: true };
  private readonly subscribers = new Set<() => void>();
  private transcript?: () => string;
  private writer?: (bytes: Uint8Array | string, reset?: boolean) => void;
  private focusTerminal?: () => void;
  private output: (Uint8Array | string)[] = [];
  private attempt?: string;
  private archive?: string;
  private size: Size = { cols: 80, rows: 24 };
  private connecting?: Promise<void>;
  private selected = false;
  private passwordUpdatesAllowed = false;
  private passwordTimer?: ReturnType<typeof setTimeout>;
  private inputQueue: Promise<void> = Promise.resolve();
  private inputCount = 0;

  constructor(private bridge: Bridge) {}

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.subscribers.add(listener);
    return () => { this.subscribers.delete(listener); };
  };

  private update(next: Partial<PaneSnapshot>) {
    this.state = { ...this.state, ...next };
    for (const subscriber of this.subscribers) subscriber();
  }

  attach(writer: NonNullable<Pane['writer']>, focus: () => void) {
    this.writer = writer;
    this.focusTerminal = focus;
    for (const bytes of this.output) writer(bytes);
    this.output = [];
    return () => {
      if (writer !== this.writer) return;
      this.writer = undefined;
      this.focusTerminal = undefined;
    };
  }

  focus() { this.focusTerminal?.(); }

  private print(bytes: Uint8Array | string) {
    if (this.writer) this.writer(bytes);
    else this.output.push(bytes);
  }

  restore(target: Target) {
    this.update({ target, status: 'closed', message: '按 Enter 重新连接' });
  }

  start(target: Target) {
    this.disconnect();
    this.forgetArchive();
    const id = newId();
    this.attempt = id;
    this.passwordUpdatesAllowed = true;
    this.archive = id;
    this.output = [];
    this.writer?.('', true);
    const { secret, ...reconnectTarget } = target;
    this.update({ target: reconnectTarget, status: 'connecting', hostKey: undefined, secretRequest: undefined, message: undefined, cwd: undefined, rtt: undefined, exit: undefined, unreadAlert: false, alerts: undefined, filter: false });
    const startSize = { ...this.size };
    const pending = this.bridge.connect(id, { ...reconnectTarget, secret }, startSize, this.state.highlight, event => this.receive(id, event));
    this.connecting = pending;
    void pending.then(() => {
      if (this.attempt !== id) return this.bridge.close(id);
      if (startSize.cols !== this.size.cols || startSize.rows !== this.size.rows) return this.bridge.resize(id, this.size);
    }).catch(error => {
      if (id === this.attempt && this.state.status !== 'closed' && this.state.status !== 'error') {
        this.receive(id, { type: 'closed', message: String(error), error: true });
      }
    }).finally(() => { if (this.connecting === pending) this.connecting = undefined; });
  }

  private receive(id: string, event: SshEvent) {
    if (this.attempt !== id) return;
    switch (event.type) {
      case 'output': this.print(Uint8Array.from(event.bytes)); break;
      case 'connected': this.update({ status: 'connected', message: undefined, hostKey: undefined, secretRequest: undefined }); break;
      case 'passwordUpdate':
        if (!this.selected || !this.passwordUpdatesAllowed || this.state.status !== 'connected') {
          this.discardPasswordUpdates();
          break;
        }
        this.passwordTimer ??= setTimeout(() => this.discardPasswordUpdates(), 60_000);
        this.update({ passwordOffers: [...(this.state.passwordOffers ?? []), event.offer] });
        break;
      case 'hostKey': this.update({ hostKey: event, secretRequest: undefined }); break;
      case 'secretRequired': this.update({ secretRequest: event, hostKey: undefined }); break;
      case 'rtt': this.update({ rtt: event.milliseconds }); break;
      case 'exit': this.update({ exit: event.code }); break;
      case 'warning': this.warn(event.message); break;
      case 'closed':
        this.attempt = undefined;
        this.clearPasswordOffers();
        this.update({ status: event.error ? 'error' : 'closed', message: event.message, hostKey: undefined, secretRequest: undefined });
        break;
    }
  }

  recordAlerts(errors: number, warnings: number) {
    if (this.state.alerts?.errors !== errors || this.state.alerts?.warnings !== warnings) this.update({ alerts: { errors, warnings } });
  }

  setFilter(filter: boolean) {
    if (Boolean(this.state.filter) !== filter) this.update({ filter });
  }

  markUnread(unreadAlert: boolean) {
    if (Boolean(this.state.unreadAlert) !== unreadAlert) this.update({ unreadAlert });
  }

  readTranscript(reader: () => string) {
    this.transcript = reader;
    return () => { if (this.transcript === reader) this.transcript = undefined; };
  }

  log() {
    return this.transcript?.() ?? '';
  }

  archiveId() {
    return this.archive;
  }

  private forgetArchive() {
    const archive = this.archive;
    this.archive = undefined;
    if (archive) void this.bridge.archiveForget(archive).catch(() => undefined);
  }

  workingDirectory(cwd: string) {
    if (this.state.cwd !== cwd) this.update({ cwd });
  }

  files(request: FileRequest, progress?: (event: TransferProgress) => void) {
    const id = this.attempt;
    if (!id || this.state.status !== 'connected' || this.state.target?.local) return Promise.reject(new Error('当前没有可用的 SSH 连接'));
    return this.bridge.files(id, request, progress);
  }

  deliveryInstance() {
    return this.state.status === 'connected' ? this.attempt : undefined;
  }

  fileSession() {
    return this.state.status === 'connected' && !this.state.target?.local ? this.attempt : undefined;
  }

  warn(message: string) {
    this.update({ message });
  }

  async answer(accept: boolean) {
    const { hostKey } = this.state;
    const id = this.attempt;
    if (!id || !hostKey) return;
    try {
      await this.bridge.answer(id, hostKey.fingerprint, accept);
      if (this.attempt === id && this.state.hostKey === hostKey) this.update({ hostKey: undefined });
    } catch (error) {
      if (this.attempt === id) this.warn(String(error));
    }
  }

  async submitSecret(value: string) {
    const id = this.attempt;
    const request = this.state.secretRequest;
    if (!id || !request) return;
    try {
      await this.bridge.answerSecret(id, request.request, value);
      if (this.attempt === id && this.state.secretRequest === request) this.update({ secretRequest: undefined, message: undefined });
    } catch (error) { if (this.attempt === id) this.warn(String(error)); }
  }

  cancelSecret() {
    this.disconnect();
    this.update({ status: 'closed', secretRequest: undefined, message: '认证已取消' });
  }

  setSelected(selected: boolean) {
    this.selected = selected;
    if (!selected) this.discardPasswordUpdates();
  }

  private clearPasswordOffers() {
    clearTimeout(this.passwordTimer);
    this.passwordTimer = undefined;
    if (this.state.passwordOffers) this.update({ passwordOffers: undefined });
  }

  private discardPasswordUpdates() {
    this.passwordUpdatesAllowed = false;
    this.clearPasswordOffers();
    const id = this.attempt;
    if (id) void (this.connecting ?? Promise.resolve())
      .then(() => this.bridge.discardPasswordUpdates(id)).catch(() => undefined);
  }

  async answerPasswordUpdate(offer: PasswordOffer, save: boolean, notify: (message: string) => void) {
    const id = this.attempt;
    if (!id || !this.selected || !this.state.passwordOffers?.includes(offer)) return;
    this.update({ passwordOffers: this.state.passwordOffers.filter(candidate => candidate !== offer) });
    try {
      await this.bridge.answerPasswordUpdate(id, offer.reference, save);
      if (save) notify(`已更新「${offer.name}」的密码`);
    } catch (error) {
      if (save) notify(`更新密码失败：${String(error)}`);
    }
  }

  write(text: string, binary = false) {
    const id = this.attempt;
    if (!id || this.state.status !== 'connected') return;
    const bytes = binary ? Uint8Array.from(text, c => c.charCodeAt(0)) : utf8.encode(text);
    if (this.inputCount + bytes.length > 512 * 1024) {
      this.warn('待发送输入超过 512 KB，请缩小粘贴内容');
      return;
    }
    this.inputCount += bytes.length;
    this.inputQueue = this.inputQueue.then(async () => {
      for (let offset = 0; offset < bytes.length && this.attempt === id; offset += inputLimit) {
        await this.bridge.write(id, Array.from(bytes.subarray(offset, offset + inputLimit)));
      }
    }).catch(error => {
      if (this.attempt === id) this.warn(String(error));
    }).finally(() => { this.inputCount -= bytes.length; });
  }

  resize(size: Size) {
    if (size.cols === this.size.cols && size.rows === this.size.rows) return;
    this.size = size;
    this.update({ size });
    if (this.attempt && !this.connecting) {
      const id = this.attempt;
      void this.bridge.resize(id, size).catch(error => { if (this.attempt === id) this.warn(String(error)); });
    }
  }

  toggleHighlight() {
    const enabled = !this.state.highlight;
    this.update({ highlight: enabled });
    if (this.attempt) {
      const id = this.attempt;
      void (this.connecting ?? Promise.resolve()).then(() => {
        if (id === this.attempt) return this.bridge.highlight(id, enabled);
      }).catch(error => { if (this.attempt === id) this.warn(String(error)); });
    }
  }

  disconnect() {
    const id = this.attempt;
    this.attempt = undefined;
    this.clearPasswordOffers();
    if (id) void this.bridge.close(id).catch(() => undefined);
  }

  clear() {
    this.disconnect();
    this.forgetArchive();
    this.output = [];
    this.writer?.('', true);
    this.update({ status: 'empty', target: undefined, hostKey: undefined, secretRequest: undefined, message: undefined });
  }
}

export type Layout = 1 | 2 | 3 | 4 | 5;
export interface Tab {
  id: string;
  title: string;
  panes: Pane[];
  layout: Layout;
  active: number;
  horizontal: number;
  vertical: number;
  broadcast: boolean;
  zoom?: boolean;
}

export function makeTab(bridge: Bridge, title: string): Tab {
  return {
    id: newId(), title, panes: [new Pane(bridge)],
    layout: 1, active: 0, horizontal: 50, vertical: 50, broadcast: false,
  };
}

export function paneCount(layout: Layout) { return layout === 5 ? 3 : layout === 4 ? 4 : Math.min(layout, 2); }

export function fuzzy(text: string, query: string) {
  let offset = 0;
  const normalized = text.toLowerCase();
  for (const character of query.trim().toLowerCase()) {
    if (character === ' ') continue;
    const next = normalized.indexOf(character, offset);
    if (next < 0) return false;
    offset = next + 1;
  }
  return true;
}
