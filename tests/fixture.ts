import type { Page } from '@playwright/test';
import type { Bootstrap, Profile, UpdateSnapshot } from '../src/types';

const profiles: Profile[] = [
  { id: 'prod', name: '生产网关', group: '生产环境', host: 'gateway.prod.example', username: 'ops', port: 22, auth: 'password', keyPath: '', hasSecret: true },
  { id: 'api', name: 'API 服务', group: '生产环境', host: 'api-02.prod.example', username: 'deploy', port: 22, auth: 'key', keyPath: '/fixtures/deploy', hasSecret: true },
  { id: 'stage', name: '预发布', group: '开发与测试', host: 'staging.example', username: 'dev', port: 2222, auth: 'password', keyPath: '', hasSecret: true },
  { id: 'logs', name: '日志节点', group: '开发与测试', host: 'logs.example', username: 'ops', port: 22, auth: 'key', keyPath: '/fixtures/ops', hasSecret: true },
];
const update: UpdateSnapshot = {
  phase: 'idle', current: '0.2.5', version: null, notes: '', transferred: 0, total: null, error: null,
  stage: null, available: true, information: null, releases: 'https://github.com/tangyuanx/Terminal/releases',
};
const initial: Bootstrap = {
  profiles, groups: [], persistentSecrets: true, directoryPickerAvailable: true, update,
  settings: {
    fontSize: 13,
    defaultLocalShell: 'powershell',
    logs: { enabled: true, stripAnsi: true, timestamps: false, rotateMb: 50, directory: '' },
    highlight: true,
    rules: [
      { enabled: true, pattern: 'ERROR|FATAL|FAIL|Exception', regex: false, color: '#f78489', scope: 'word' },
      { enabled: true, pattern: 'WARN|WARNING', regex: false, color: '#edb675', scope: 'word' },
      { enabled: true, pattern: 'INFO', regex: false, color: '#80d6ae', scope: 'word' },
      { enabled: true, pattern: 'DEBUG|TRACE', regex: false, color: '#8da9df', scope: 'word' },
    ],
  },
};

export async function fixture(page: Page, options: {
  hostKey?: boolean; updateFailures?: boolean; unavailable?: boolean; shellOutput?: string; holdSettingsSave?: boolean;
  stalePassword?: string; releaseNotes?: string; holdClipboard?: boolean; profiles?: Profile[];
  failTopmost?: boolean; delivery?: boolean; gitBashUnavailable?: boolean;
} = {}) {
  await page.addInitScript(({ initial, options }) => {
    if (!localStorage.getItem('terminal.theme')) localStorage.setItem('terminal.theme', JSON.stringify('dark'));
    const state = structuredClone(initial);
    const savedSettings = localStorage.getItem('fixture.settings');
    if (savedSettings) state.settings = { ...state.settings, ...JSON.parse(savedSettings) };
    const savedProfiles = localStorage.getItem('fixture.profiles');
    if (savedProfiles) state.profiles = JSON.parse(savedProfiles);
    else if (options.profiles) state.profiles = options.profiles;
    const normalizeGroup = (name: string) => name.trim() === '未分组' ? '' : name.trim();
    const savedGroups = localStorage.getItem('fixture.groups');
    state.profiles.forEach(profile => { profile.group = normalizeGroup(profile.group); });
    state.groups = [...new Set([...(savedGroups ? JSON.parse(savedGroups) as string[] : []).map(normalizeGroup),
      ...state.profiles.map(profile => profile.group)])];
    const storeProfiles = () => {
      localStorage.setItem('fixture.profiles', JSON.stringify(state.profiles));
      localStorage.setItem('fixture.groups', JSON.stringify(state.groups));
      return structuredClone({ profiles: state.profiles, groups: state.groups });
    };
    if (options.unavailable) {
      state.update.available = false;
      state.update.information = '自动更新未启用，缺少签名公钥。可在 GitHub Releases 查看发布。';
    }
    const callbacks = new Map<number, (event: unknown) => void>();
    let lastCallback = 0;
    const update = state.update;
    const files = new Map<string, string | null>([
      ['/home/ops/logs', null], ['/home/ops/deploy', null], ['/home/ops/gateway.conf', '# Gateway configuration\n[server]\nlisten = 8443\nworkers = 4\nlog_level = "info"\n'],
      ['/home/ops/deploy.sh', '#!/bin/sh\nprintf ready\n'], ['/home/ops/README.md', 'Fixture host for browser verification.\n'],
    ]);
    const uploads = new Map<string, { path: string; progress: number; index: number; total: number; chunks: Uint8Array[] }>();
    const conversations = new Map<string, {
      event: number; index: number; missingPassword?: boolean; stale?: boolean; discarded?: boolean;
      offer?: boolean; host: string; name: string; user: string;
    }>();
    const calls: { cmd: string; params: Record<string, any> }[] = [];
    const deliveryEvents = new Map<string, number>();
    const deliveryGrants = new Set<string>();
    let deliveryTicket: { ticket: string; instance: string; captured: boolean } | undefined;
    let releaseSettingsSave = () => {};
    const heldSave = options.holdSettingsSave ? new Promise<void>(resolve => { releaseSettingsSave = resolve; }) : undefined;
    let firstSettingsSave = true;
    const fixture = {
      calls, update, releaseSettingsSave, failDownload: options.updateFailures ? 1 : 0,
      failInstall: options.updateFailures ? 1 : 0, failMove: false, failGroupEdit: false, updatedPassword: false,
      downloadDirectory: null as string | null, failSftpDownload: false, alwaysOnTop: false, failTopmost: options.failTopmost,
    };
    Object.assign(window, { terminalFixture: fixture });
    const emit = (id: string, message: unknown) => {
      const conversation = conversations.get(id);
      if (conversation) callbacks.get(conversation.event)?.({ index: conversation.index++, message });
    };
    if (options.delivery) {
      if (!navigator.userAgent.includes('Windows')) {
        Object.defineProperty(navigator, 'userAgent', { value: navigator.userAgent + ' Windows' });
      }
      Object.assign(window, { __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} } });
      Object.assign(fixture, {
        deliveryHit(point: { x: number; y: number }, ticket: string, instance?: string) {
          deliveryTicket = instance ? { ticket, instance, captured: false } : undefined;
          const event = 'tools-delivery-hit';
          const id = deliveryEvents.get(event);
          if (id !== undefined) callbacks.get(id)?.({ event, id, payload: {
            ticket, x: point.x * devicePixelRatio, y: point.y * devicePixelRatio, app: 'tools-workbench.exe', pid: 42,
          } });
        },
        deliveryGranted(instance: string) { return deliveryGrants.has(instance); },
        closeDeliverySession(instance: string) {
          emit(instance, { type: 'closed', error: false, message: '连接已断开' });
          conversations.delete(instance);
          deliveryGrants.delete(instance);
        },
      });
    }
    const output = (id: string, value: string) => emit(id, { type: 'output', bytes: Array.from(new TextEncoder().encode(value)) });
    const authenticate = (id: string) => {
      const conversation = conversations.get(id);
      if (conversation?.stale) emit(id, { type: 'warning', message: '密码认证失败，请重新输入' });
      if (conversation?.stale || conversation?.missingPassword) {
        emit(id, { type: 'secretRequired', host: conversation.host, username: conversation.user, key: false, request: 1 });
      } else shell(id);
    };
    Object.assign(fixture, { sendOutput(value: string) {
      const id = Array.from(conversations.keys()).at(-1);
      if (id) output(id, value);
    } });
    const color = (ansi: string, word: string) => `\x1b[${ansi}m${word}\x1b[0m`;
    const shell = (id: string) => {
      const conversation = conversations.get(id);
      if (!conversation) return;
      const { host, user } = conversation;
      const hostname = host.split('.')[0];
      const prompt = `${color('32', `${user}@${hostname}`)}:${color('34', '~')}$ `;
      const report = [
        `\x1b[1m${hostname}\x1b[0m   Ubuntu 24.04.2 LTS`,
        'Last login: Sat Dec 12 12:48:15 2026 from 127.0.0.1',
        '',
        prompt + 'systemctl status terminal-gateway --no-pager',
        '● terminal-gateway.service - Terminal API Gateway',
        '     Loaded: loaded (/etc/systemd/system/terminal-gateway.service; enabled)',
        '     Active: active (running) · 8 workers',
        '',
        prompt + 'journalctl -u terminal-gateway -n 8 --no-pager',
        `09:41:12  ${color('32', 'INFO ')}  sshd            accepted authentication`,
        `09:41:12  ${color('90', 'DEBUG')}  sshd            allocated xterm-256color`,
        `09:41:14  ${color('32', 'INFO ')}  gateway         listening on port 8443`,
        `09:41:18  ${color('33', 'WARN ')}  healthcheck     upstream latency 240 ms`,
        `09:41:22  ${color('31', 'ERROR')}  worker          upstream timed out`,
        `09:41:24  ${color('32', 'INFO ')}  worker          connection recovered`,
        `09:41:26  ${color('32', 'INFO ')}  gateway        POST /api/v2/orders  200 OK  42ms`,
        `09:41:28  ${color('33', 'WARN ')}  ratelimit      queue at 72% capacity`,
        `09:41:32  ${color('32', 'INFO ')}  upstream       switched to standby`,
        `09:41:34  ${color('90', 'DEBUG')}  metrics        buffer flushed  active_conns=614`,
        '',
        prompt + 'uptime',
        ' 09:41:35  up 2 days,  3:12,  load average: 0.13, 0.10, 0.09',
        '',
        prompt,
      ].join('\r\n');
      // Channel delivery starts inside the invoke, before the command promise resolves.
      emit(id, { type: 'connected' });
      emit(id, { type: 'rtt', milliseconds: 18 });
      output(id, options.shellOutput ?? report);
    };
    const transition = (phase: UpdateSnapshot['phase'], stage: UpdateSnapshot['stage'] = null, error: string | null = null) => {
      Object.assign(update, { phase, stage, error });
      return structuredClone(update);
    };
    let download = 0;
    let clipboard = 'printf test';
    Object.assign(window, { __TAURI_INTERNALS__: {
      transformCallback: (callback: (event: unknown) => void) => { callbacks.set(++lastCallback, callback); return lastCallback; },
      unregisterCallback: (id: number) => callbacks.delete(id),
      invoke: async (cmd: string, params: Record<string, any> = {}, invokeOptions?: { headers: Record<string, string> }) => {
        const captured = { ...params };
        if (cmd === 'ssh_start' || cmd === 'local_start') captured.events = params.events.id;
        if (cmd === 'ssh_start') delete captured.secret;
        if (cmd === 'ssh_secret') delete captured.value;
        if (cmd === 'save_profile') captured.secret = { action: params.secret.action };
        if (cmd === 'sftp_upload_chunk') {
          const transfer = invokeOptions?.headers['x-terminal-transfer'] ?? '';
          const upload = uploads.get(transfer)!;
          const bytes = params as unknown as Uint8Array;
          calls.push({ cmd, params: { transfer, bytes: bytes.length } });
          upload.chunks.push(bytes);
          callbacks.get(upload.progress)?.({ index: upload.index++, message: {
            transferred: upload.chunks.reduce((total, chunk) => total + chunk.length, 0), total: upload.total,
          } });
          return;
        }
        if (cmd === 'sftp_download') captured.progress = params.progress.id;
        calls.push({ cmd, params: captured });
        switch (cmd) {
          case 'initialize': return structuredClone(state);
          case 'validate_rules': return params.lines.map((line: string) => {
            const keyword = /ERROR|WARN|INFO|DEBUG/.exec(line);
            if (!params.enabled || !keyword) return [{ text: line, color: null }];
            const rule = params.rules.find((item: { enabled: boolean; pattern: string }) => item.enabled && item.pattern.includes(keyword[0]));
            return [{ text: line.slice(0, keyword.index), color: null }, { text: keyword[0], color: rule?.color ?? null },
              { text: line.slice(keyword.index + keyword[0].length), color: null }];
          });
          case 'desktop_ready': case 'window_action': case 'open_terminal_url': return;
          case 'plugin:event|listen':
            if (!options.delivery) throw new Error('Fixture events unavailable');
            deliveryEvents.set(params.event, params.handler);
            return params.handler;
          case 'plugin:event|unlisten':
            deliveryEvents.delete(params.event);
            callbacks.delete(params.eventId);
            return;
          case 'tools_delivery_capture':
            if (!deliveryTicket || deliveryTicket.ticket !== params.ticket || deliveryTicket.instance !== params.instance
              || deliveryTicket.captured || !conversations.has(params.instance)) return false;
            deliveryTicket.captured = true;
            return true;
          case 'tools_delivery_answer':
            if (deliveryTicket?.ticket !== params.ticket) return;
            if (params.approved && deliveryTicket.captured && conversations.has(deliveryTicket.instance)) {
              deliveryGrants.add(deliveryTicket.instance);
            }
            deliveryTicket = undefined;
            return;
          case 'tools_delivery_revoke': return deliveryGrants.delete(params.instance);
          case 'window_always_on_top':
            if (typeof params.enabled === 'boolean') {
              if (fixture.failTopmost) throw new Error('fixture window unavailable');
              fixture.alwaysOnTop = params.enabled;
            }
            return fixture.alwaysOnTop;
          case 'local_start':
            conversations.set(params.id, { event: params.events.id, index: 0, host: 'local', name: 'Shell', user: 'fixture' });
            if (params.shell === 'gitBash' && options.gitBashUnavailable) {
              emit(params.id, { type: 'closed', error: true, message: '找不到 Git Bash（bash.exe）。请安装 Git for Windows，或将其 git.exe 所在目录加入 PATH 后重新启动 Terminal。' });
              return;
            }
            shell(params.id);
            return;
          case 'archive_preview':
            return { text: 'upstream timed out\nolder archived line', files: 2, bytes: 37, truncated: false };
          case 'archive_export': return '/fixtures/Downloads/session.log';
          case 'archive_forget': return;
          case 'sftp_upload_start':
            uploads.set(params.transfer, { path: params.path, progress: params.progress.id, index: 0, total: params.total, chunks: [] });
            return;
          case 'sftp_upload_end': {
            const upload = uploads.get(params.transfer)!;
            if (params.commit) files.set(upload.path, await new Blob(upload.chunks as Uint8Array<ArrayBuffer>[]).text());
            uploads.delete(params.transfer);
            return;
          }
          case 'sftp_choose_download_directory': return fixture.downloadDirectory;
          case 'sftp_download': {
            if (fixture.failSftpDownload) throw new Error('fixture download directory unavailable');
            const data = new TextEncoder().encode(files.get(params.path) ?? '');
            callbacks.get(params.progress.id)?.({ index: 0, message: { transferred: data.length, total: data.length } });
            return `${params.directory ?? '/fixtures/Downloads'}/${params.path.split('/').at(-1)}`;
          }
          case 'sftp_request': {
            const request = params.request;
            const path = request.path === '.' ? '/home/ops' : request.path;
            if (request.kind === 'list') return { kind: 'listing', path, entries: [...files.entries()]
              .filter(([name]) => name.slice(0, name.lastIndexOf('/')) === path)
              .map(([name, content]) => ({ name: name.split('/').at(-1), directory: content === null, size: content?.length ?? 0 })) };
            if (request.kind === 'preview') return { kind: 'text', text: files.get(path) };
            if (request.kind === 'save') files.set(path, request.text);
            if (request.kind === 'mkdir') files.set(path, null);
            if (request.kind === 'delete') files.delete(path);
            return { kind: 'done' };
          }
          case 'save_profile': {
            const profile: Profile = { ...params.profile, group: normalizeGroup(params.profile.group) };
            const existing = state.profiles.find(item => item.id === (params.source ?? profile.id));
            profile.hasSecret = params.secret.action === 'replace' || params.secret.action === 'keep' && Boolean(existing?.hasSecret);
            const index = state.profiles.findIndex(item => item.id === profile.id);
            if (index === -1) state.profiles.push(profile);
            else state.profiles[index] = profile;
            if (!state.groups.includes(profile.group)) state.groups.push(profile.group);
            return storeProfiles();
          }
          case 'delete_profile':
            state.profiles = state.profiles.filter(item => item.id !== params.id);
            return storeProfiles();
          case 'move_profile': {
            const profile = state.profiles.find(item => item.id === params.id);
            if (fixture.failMove || !profile || profile.group !== params.from) throw new Error('会话分组已更改，请重试');
            if (profile.group === params.to) return false;
            if (!params.to || !state.groups.includes(params.to)) throw new Error('目标分组已不存在');
            profile.group = params.to;
            storeProfiles();
            return true;
          }
          case 'edit_group': {
            if (fixture.failGroupEdit) throw new Error('保存分组失败');
            const { action, name: input, from } = params.edit;
            const name = normalizeGroup(input);
            if (action === 'delete') {
              if (!name || !state.groups.includes(name)) throw new Error('分组已不存在');
              if (state.profiles.some(profile => profile.group === name)) throw new Error('请先将会话移到其他分组或未分组');
              state.groups = state.groups.filter(group => group !== name);
            } else {
              if (!name) throw new Error('请输入组名，不能使用「未分组」');
              if (state.groups.includes(name)) throw new Error('分组名称已存在');
              if (action === 'rename') {
                const index = state.groups.indexOf(from);
                if (index === -1) throw new Error('分组已不存在');
                state.groups[index] = name;
                state.profiles.forEach(profile => { if (profile.group === from) profile.group = name; });
              } else state.groups.push(name);
            }
            return storeProfiles();
          }
          case 'save_settings':
            if (firstSettingsSave) {
              firstSettingsSave = false;
              await heldSave;
            }
            state.settings = structuredClone(params.settings);
            localStorage.setItem('fixture.settings', JSON.stringify(state.settings));
            return;
          case 'ssh_start': {
            const profile = params.connection ?? state.profiles.find(item => item.id === params.savedId);
            const id = params.id;
            conversations.set(id, {
              event: params.events.id, index: 0, host: profile.host, name: profile.name, user: profile.username,
              missingPassword: profile.auth === 'password' && (!profile.hasSecret || params.skipStored) && !params.secret,
              stale: Boolean(options.stalePassword && options.stalePassword === params.savedId && profile.hasSecret
                && profile.auth === 'password' && !params.skipStored && !params.secret && !fixture.updatedPassword),
            });
            if (options.hostKey) emit(id, { type: 'hostKey', host: `[${profile.host}]:${profile.port}`, algorithm: 'ssh-ed25519', fingerprint: 'SHA256:fixtureFingerprintForHeadlessTest' });
            else authenticate(id);
            return;
          }
          case 'ssh_answer':
            if (params.accept) authenticate(params.id);
            else emit(params.id, { type: 'closed', message: '主机密钥未获信任', error: true });
            return;
          case 'ssh_secret': {
            const conversation = conversations.get(params.id);
            if (!conversation || params.request !== 1) throw new Error('认证请求已结束');
            if (conversation.stale && params.value !== 'retry-fixture') {
              emit(params.id, { type: 'closed', error: true, message: 'SSH 认证被服务器拒绝' });
              return;
            }
            shell(params.id);
            if (conversation.stale && !conversation.discarded) {
              conversation.offer = true;
              emit(params.id, { type: 'passwordUpdate', offer: { reference: 'target', name: conversation.name, jump: false } });
            }
            return;
          }
          case 'ssh_password_update': {
            const conversation = conversations.get(params.id);
            if (!conversation?.offer || params.reference !== 'target') throw new Error('密码更新确认已失效');
            conversation.offer = false;
            if (params.save) fixture.updatedPassword = true;
            return;
          }
          case 'ssh_discard_password_updates': {
            const conversation = conversations.get(params.id);
            if (conversation) Object.assign(conversation, { offer: false, discarded: true });
            return;
          }
          case 'ssh_input':
            output(params.id, new TextDecoder().decode(Uint8Array.from(params.bytes)));
            return;
          case 'ssh_close':
            conversations.delete(params.id);
            deliveryGrants.delete(params.id);
            return;
          case 'ssh_highlight': case 'ssh_resize': return;
          case 'clipboard_read':
            if (!options.holdClipboard) return clipboard;
            return new Promise<string>((resolve, reject) => Object.assign(fixture, {
              releaseClipboard: (text = clipboard) => resolve(text),
              rejectClipboard: () => reject(new Error('fixture clipboard unavailable')),
            }));
          case 'clipboard_write': clipboard = params.text; return;
          case 'update_snapshot': return structuredClone(update);
          case 'update_check':
            Object.assign(update, {
              version: '0.3.0',
              notes: options.releaseNotes ?? '## Terminal v0.3.0\n\n本次更新改进终端工作区。\n\n- 新增会话标签和四分屏，可独立重连各窗格。\n- 改进 SSH 主机指纹确认与连接状态反馈。\n- 优化 ANSI 高亮和会话日志滚动。',
            });
            return transition('available');
          case 'update_download': {
            const attempt = ++download;
            Object.assign(update, { transferred: 0, total: 12_400_000 });
            transition('downloading');
            const steps = fixture.failDownload > 0 ? 20 : 4;
            for (let step = 1; step <= steps; step += 1) {
              await new Promise(resolve => setTimeout(resolve, 100));
              if (attempt !== download) return structuredClone(update);
              update.transferred = Math.round(update.total! * step / steps);
            }
            if (fixture.failDownload > 0) { fixture.failDownload -= 1; return transition('error', 'download', '网络连接中断'); }
            return transition('downloaded');
          }
          case 'update_cancel': download += 1; update.transferred = 0; update.total = null; return transition('available');
          case 'update_install':
            transition('installing');
            await new Promise(resolve => setTimeout(resolve, 300));
            if (fixture.failInstall > 0) { fixture.failInstall -= 1; return transition('error', 'install', '安装程序暂时无法启动'); }
            return transition('installing');
          case 'open_releases': case 'open_logs': return;
          default: throw new Error(`Unhandled mock IPC: ${cmd}`);
        }
      },
    } });
  }, { initial, options });
  await page.goto('/');
  await page.waitForFunction(() => (window as Window & { terminalFixture?: { calls: { cmd: string }[] } })
    .terminalFixture?.calls.some(call => call.cmd === 'desktop_ready'));
}
