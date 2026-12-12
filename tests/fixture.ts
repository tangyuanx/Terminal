import type { Page } from '@playwright/test';
import type { Bootstrap, Profile, UpdateSnapshot } from '../src/types';

const profiles: Profile[] = [
  { id: 'prod', name: '生产网关', group: '生产环境', host: 'gateway.prod.example', username: 'ops', port: 22, auth: 'password', keyPath: '', hasSecret: true },
  { id: 'api', name: 'API 服务', group: '生产环境', host: 'api-02.prod.example', username: 'deploy', port: 22, auth: 'key', keyPath: '/fixtures/deploy', hasSecret: true },
  { id: 'stage', name: '预发布', group: '开发与测试', host: 'staging.example', username: 'dev', port: 2222, auth: 'password', keyPath: '', hasSecret: true },
  { id: 'logs', name: '日志节点', group: '开发与测试', host: 'logs.example', username: 'ops', port: 22, auth: 'key', keyPath: '/fixtures/ops', hasSecret: true },
];
const update: UpdateSnapshot = {
  phase: 'idle', current: '0.1.0', version: null, notes: '', transferred: 0, total: null, error: null,
  stage: null, available: true, information: null, releases: 'https://github.com/tangyuanx/Terminal/releases',
};
const initial: Bootstrap = {
  profiles, persistentSecrets: true, update,
  settings: {
    fontSize: 14,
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

export async function fixture(page: Page, options: { hostKey?: boolean; updateFailures?: boolean; unavailable?: boolean } = {}) {
  await page.addInitScript(({ initial, options }) => {
    const state = structuredClone(initial);
    if (options.unavailable) {
      state.update.available = false;
      state.update.information = '自动更新未启用，缺少签名公钥。可在 GitHub Releases 查看发布。';
    }
    const callbacks = new Map<number, (event: unknown) => void>();
    let lastCallback = 0;
    const update = state.update;
    const conversations = new Map<string, { event: number; index: number; accepted: boolean; host: string; name: string; user: string }>();
    const calls: { cmd: string; params: Record<string, any> }[] = [];
    const fixture = { calls, update, failDownload: options.updateFailures ? 1 : 0, failInstall: options.updateFailures ? 1 : 0 };
    Object.assign(window, { terminalFixture: fixture });
    const emit = (id: string, message: unknown) => {
      const conversation = conversations.get(id);
      if (conversation) callbacks.get(conversation.event)?.({ index: conversation.index++, message });
    };
    const output = (id: string, value: string) => emit(id, { type: 'output', bytes: Array.from(new TextEncoder().encode(value)) });
    const color = (rgb: string, word: string) => `\x1b[38;2;${rgb}m${word}\x1b[0m`;
    const shell = (id: string) => {
      const conversation = conversations.get(id);
      if (!conversation) return;
      const { host, user } = conversation;
      const hostname = host.split('.')[0];
      const prompt = `${color('120;218;176', `${user}@${hostname}`)}:${color('139;174;250', '~')}$ `;
      const report = [
        `\x1b[1m${hostname}\x1b[0m   Ubuntu 24.04.2 LTS`,
        '',
        prompt + 'journalctl -u terminal-gateway -n 8 --no-pager',
        `09:41:12  ${color('128;214;174', 'INFO ')}  sshd            accepted authentication`,
        `09:41:12  ${color('141;169;223', 'DEBUG')}  sshd            allocated xterm-256color`,
        `09:41:14  ${color('128;214;174', 'INFO ')}  gateway         listening on port 8443`,
        `09:41:18  ${color('237;182;117', 'WARN ')}  healthcheck     upstream latency 240 ms`,
        `09:41:22  ${color('247;132;137', 'ERROR')}  worker          upstream timed out`,
        `09:41:24  ${color('128;214;174', 'INFO ')}  worker          connection recovered`,
        '',
        prompt,
      ].join('\r\n');
      // Channel delivery starts inside the invoke, before the command promise resolves.
      emit(id, { type: 'connected' });
      output(id, report);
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
      invoke: async (cmd: string, params: Record<string, any> = {}) => {
        const captured = { ...params };
        if (cmd === 'ssh_start') captured.events = params.events.id;
        calls.push({ cmd, params: captured });
        switch (cmd) {
          case 'initialize': return structuredClone(state);
          case 'desktop_ready': return;
          case 'save_profile': {
            const profile = { ...params.profile };
            const existing = state.profiles.find(item => item.id === (params.source ?? profile.id));
            profile.hasSecret = params.secret.action === 'replace' || params.secret.action === 'keep' && Boolean(existing?.hasSecret);
            state.profiles = [...state.profiles.filter(item => item.id !== profile.id), profile];
            return structuredClone(state.profiles);
          }
          case 'delete_profile':
            state.profiles = state.profiles.filter(item => item.id !== params.id);
            return structuredClone(state.profiles);
          case 'save_settings': state.settings = structuredClone(params.settings); return;
          case 'ssh_start': {
            const profile = params.connection ?? state.profiles.find(item => item.id === params.savedId);
            const id = params.id;
            conversations.set(id, { event: params.events.id, index: 0, accepted: false, host: profile.host, name: profile.name, user: profile.username });
            if (options.hostKey) emit(id, { type: 'hostKey', host: `[${profile.host}]:${profile.port}`, algorithm: 'ssh-ed25519', fingerprint: 'SHA256:fixtureFingerprintForHeadlessTest' });
            else shell(id);
            return;
          }
          case 'ssh_answer':
            if (params.accept) shell(params.id);
            else emit(params.id, { type: 'closed', message: '主机密钥未获信任', error: true });
            return;
          case 'ssh_input':
            output(params.id, new TextDecoder().decode(Uint8Array.from(params.bytes)));
            return;
          case 'ssh_close': conversations.delete(params.id); return;
          case 'ssh_highlight': case 'ssh_resize': return;
          case 'clipboard_read': return clipboard;
          case 'clipboard_write': clipboard = params.text; return;
          case 'update_snapshot': return structuredClone(update);
          case 'update_check':
            Object.assign(update, {
              version: '0.2.0',
              notes: '• 新增会话标签和四分屏，可独立重连各窗格。\n• 改进 SSH 主机指纹确认与连接状态反馈。\n• 优化 ANSI 高亮和会话日志滚动。',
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
}
