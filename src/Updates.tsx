import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Bridge } from './bridge';
import { Icon } from './icons';
import type { UpdateSnapshot } from './types';

const START_DELAY = 25_000;
const INTERVAL = 2 * 60 * 60_000;
const REMINDER = 24 * 60 * 60_000;
const THROTTLE = 15 * 60_000;
type Action = 'check' | 'download' | 'cancel' | 'install';

function preference(version: string) {
  try { return Number(localStorage.getItem(`terminal-update:${version}`) || 0); } catch { return 0; }
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function ReleaseNotes({ markdown }: { markdown: string }) {
  const blocks: { kind: 'heading' | 'paragraph' | 'ul' | 'ol'; lines: string[] }[] = [];
  let current: typeof blocks[number] | undefined;
  for (const line of markdown.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) {
      current = undefined;
      continue;
    }
    const heading = /^#{1,6}\s+(.+)$/.exec(text);
    const bullet = /^(?:[-+*•])\s+(.+)$/.exec(text);
    const numbered = /^\d+[.)]\s+(.+)$/.exec(text);
    const kind = heading ? 'heading' : bullet ? 'ul' : numbered ? 'ol' : 'paragraph';
    const content = heading?.[1] ?? bullet?.[1] ?? numbered?.[1] ?? text;
    if (kind === 'heading' || current?.kind !== kind) {
      current = { kind, lines: [] };
      blocks.push(current);
    }
    current.lines.push(content);
  }
  return blocks.map(({ kind, lines }, index) => {
    if (kind === 'heading') return <h3 key={index}>{lines[0]}</h3>;
    if (kind === 'paragraph') return <p key={index}>{lines.join(' ')}</p>;
    const List = kind;
    return <List key={index}>{lines.map((line, item) => <li key={item}>{line}</li>)}</List>;
  });
}

export function Updates({ bridge, initial, request, statusVisible }: {
  bridge: Bridge; initial: UpdateSnapshot; request: number; statusVisible: boolean;
}) {
  const [state, setState] = useState(initial);
  const [surface, setSurface] = useState<'card' | 'details' | null>(null);
  const [notesOpen, setNotesOpen] = useState(false);
  const versionButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const [manual, setManual] = useState(false);
  const [uiError, setUiError] = useState('');
  const [reminder, setReminder] = useState(0);
  const [cancelReady, setCancelReady] = useState(false);
  const current = useRef(state);
  current.current = state;
  const lastCheck = useRef(0);
  const generation = useRef(0);
  const operation = useRef<Action | undefined>(undefined);
  const noticed = useRef<string | null>(null);
  const collapsed = useRef(false);
  const busy = ['checking', 'downloading', 'installing'].includes(state.phase);
  const version = state.version;
  const hasUpdate = Boolean(version && state.phase !== 'idle');
  const badge = hasUpdate && ['available', 'downloading', 'downloaded', 'error'].includes(state.phase);

  const act = useCallback(async (action: Action, manualCheck = true) => {
    if (action === 'check') {
      if (!current.current.available || (!manualCheck && Date.now() - lastCheck.current < THROTTLE)) return;
      if (operation.current || ['downloaded', 'installing'].includes(current.current.phase)
        || (current.current.phase === 'error' && current.current.stage !== 'check')) return;
      lastCheck.current = Date.now();
      setManual(manualCheck);
    } else if (action !== 'cancel' && operation.current) return;
    const token = ++generation.current;
    operation.current = action;
    setUiError('');
    if (action !== 'cancel') setState(value => ({ ...value, phase: { check: 'checking', download: 'downloading', install: 'installing' }[action] as UpdateSnapshot['phase'], error: null, stage: null }));
    if (action === 'download' || action === 'cancel') setCancelReady(false);
    if (action === 'download') collapsed.current = false;
    let poll: ReturnType<typeof setInterval> | undefined;
    let settled = false;
    if (action !== 'cancel') {
      poll = setInterval(() => {
        void bridge.updateSnapshot().then(snapshot => {
          if (!settled && token === generation.current && snapshot.phase !== current.current.phase
            && snapshot.phase !== 'checking' && snapshot.phase !== 'downloading' && snapshot.phase !== 'installing') return;
          if (!settled && token === generation.current) {
            if (action === 'download' && snapshot.phase === 'downloading') setCancelReady(true);
            setState(snapshot);
          }
        }).catch(() => undefined);
      }, 180);
    }
    try {
      const result = await {
        check: () => bridge.checkUpdate(manualCheck), download: bridge.downloadUpdate,
        cancel: bridge.cancelUpdate, install: bridge.installUpdate,
      }[action]();
      if (token === generation.current) setState(result);
    } catch (error) {
      if (token === generation.current) {
        setUiError(String(error));
        const stage = action === 'cancel' ? 'download' : action;
        try {
          const snapshot = await bridge.updateSnapshot();
          if (token === generation.current) {
            setCancelReady(snapshot.phase === 'downloading');
            setState(snapshot);
          }
        } catch {
          if (token === generation.current) setState(value => ({ ...value, phase: 'error', stage, error: String(error) }));
        }
      }
    } finally {
      settled = true;
      clearInterval(poll);
      if (token === generation.current) operation.current = undefined;
    }
  }, [bridge]);

  useEffect(() => {
    if (!initial.available) return;
    let startupReady = false;
    const startup = setTimeout(() => { startupReady = true; void act('check', false); }, START_DELAY);
    const interval = setInterval(() => void act('check', false), INTERVAL);
    const focus = () => { if (startupReady) void act('check', false); };
    window.addEventListener('focus', focus);
    return () => { clearTimeout(startup); clearInterval(interval); window.removeEventListener('focus', focus); };
  }, [act, initial.available]);

  useEffect(() => {
    if (!version || !['available', 'downloaded'].includes(state.phase) || manual || collapsed.current) return;
    if (noticed.current === version && !reminder) return;
    const blockedUntil = preference(version);
    if (blockedUntil > Date.now()) {
      if (Number.isFinite(blockedUntil) && blockedUntil < Number.MAX_SAFE_INTEGER) {
        const timer = setTimeout(() => setReminder(value => value + 1), blockedUntil - Date.now());
        return () => clearTimeout(timer);
      }
      return;
    }
    noticed.current = version;
    setSurface(value => value ?? 'card');
  }, [state.phase, version, manual, reminder]);

  const open = useCallback(() => {
    if (document.activeElement instanceof HTMLElement && !document.activeElement.closest('.update-surface')) {
      trigger.current = document.activeElement;
    }
    setSurface('details');
    setUiError('');
    requestAnimationFrame(() => closeButton.current?.focus());
  }, []);

  useEffect(() => {
    if (!request) return;
    open();
    void act('check');
  }, [act, open, request]);

  const hide = (dismiss: boolean, later = false) => {
    if (later) setManual(false);
    if (closeButton.current?.closest('.update-surface')?.contains(document.activeElement)) {
      (trigger.current ?? versionButton.current)?.focus();
    }
    trigger.current = null;
    setSurface(null);
    setNotesOpen(false);
    collapsed.current = state.phase === 'downloading';
    if (version && (dismiss || later)) {
      try { localStorage.setItem(`terminal-update:${version}`, String(later ? Date.now() + REMINDER : Number.MAX_SAFE_INTEGER)); } catch { /* session still suppresses the card */ }
      if (later) setReminder(value => value + 1);
    }
  };

  const phaseLabel: Record<UpdateSnapshot['phase'], string> = {
    idle: `Terminal v${state.current}`, checking: '正在检查更新…',
    available: `Terminal v${version} 可下载`, downloading: `正在下载 Terminal v${version}…`,
    downloaded: `Terminal v${version} 已通过签名校验`, installing: '正在启动安装程序…',
    error: state.stage === 'install' ? '安装失败' : state.stage === 'download' ? '下载失败' : '检查失败',
  };
  const percent = state.total ? Math.min(100, Math.round(state.transferred / state.total * 100)) : null;
  const downloading = state.phase === 'downloading';
  const download = state.phase === 'available' || (state.phase === 'error' && state.stage === 'download');
  const install = state.phase === 'downloaded' || (state.phase === 'error' && state.stage === 'install');
  const canCheck = state.available && !busy && !install && state.stage !== 'download';
  const title = state.phase === 'available' ? '可用更新' : state.phase === 'downloaded' ? '更新已就绪' : '应用更新';
  const help = install || state.phase === 'installing' ? '退出安装会结束当前终端会话。'
    : downloading ? '可收起卡片并继续使用终端，下载会在后台继续。'
    : state.phase === 'checking' ? '检查期间可继续使用终端。'
    : state.phase === 'available' ? '下载后可选择何时退出并安装。'
    : state.information;
  const dismiss = () => hide(surface === 'card' && state.phase === 'available');
  const releases = () => void bridge.openReleases().catch(error => setUiError(String(error)));
  return <>
    <button ref={versionButton} className="version-button" aria-label={`版本 v${state.current} 与更新`} onClick={open}>
      <Icon name="update" size={14}/> <span>v{state.current}</span>{badge && <span className="update-dot" aria-label="有可用更新"/>}
    </button>
    {surface && createPortal(<aside className={`update-surface${statusVisible ? '' : ' without-status'}`} aria-labelledby="update-title"
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        dismiss();
      }}>
      <div className="update-top">
        <h2 id="update-title">{title}</h2>
        <button ref={closeButton} type="button" className="update-close" aria-label={downloading ? '收起下载' : '关闭更新'} onClick={dismiss}>
          <Icon name="close" size={13}/>
        </button>
      </div>
      <div className="update-body">
        <p role="status" className={state.phase === 'error' ? 'error' : undefined}>{phaseLabel[state.phase]}</p>
        {help && <p className="update-help">{help}</p>}
        {(state.error || uiError) && <p className="error" role="alert">{uiError || state.error}</p>}
        {downloading && <div className="download-progress">
          <progress aria-label="下载进度" max={100} value={percent ?? undefined}/>
          <span>{formatBytes(state.transferred)}{state.total ? ` / ${formatBytes(state.total)} · ${percent}%` : ''}</span>
        </div>}
        {state.notes && hasUpdate && <div className="update-notes">
          <button type="button" className="update-link" aria-expanded={notesOpen} aria-controls="update-notes"
            onClick={() => setNotesOpen(value => !value)}>发行说明</button>
          <div id="update-notes" className="release-notes" role="region" aria-label="发行说明" tabIndex={0} hidden={!notesOpen}>
            {notesOpen && <ReleaseNotes markdown={state.notes}/>}
          </div>
        </div>}
      </div>
      {download && <button className="update-primary" onClick={() => void act('download')}>{state.stage === 'download' ? '重试下载' : '下载更新'}</button>}
      {install && <button className="update-primary" onClick={() => void act('install')}>{state.stage === 'install' ? '重试安装' : '退出并安装'}</button>}
      {downloading && <button className="update-primary" onClick={() => hide(false)}>在后台继续下载</button>}
      {canCheck && !download && <button className="update-primary" onClick={() => void act('check')}>{state.stage === 'check' ? '重试检查' : '检查更新'}</button>}
      <div className="update-secondary">
        {state.releases && <button className="update-link" onClick={releases}>GitHub Releases</button>}
        {download && canCheck && surface === 'details' && <button className="update-link" onClick={() => void act('check')}>检查更新</button>}
        {state.phase === 'available' && <button className="update-link" onClick={() => hide(false, true)}>稍后提醒</button>}
        {downloading && <button className="update-link" disabled={!cancelReady} onClick={() => void act('cancel')}>取消下载</button>}
      </div>
    </aside>, document.getElementById('root')!)}
  </>;
}
