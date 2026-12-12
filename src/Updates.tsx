import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Bridge } from './bridge';
import { Icon, IconButton } from './icons';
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

export function Updates({ bridge, initial, request }: { bridge: Bridge; initial: UpdateSnapshot; request: number }) {
  const [state, setState] = useState(initial);
  const [surface, setSurface] = useState<'card' | 'details' | null>(null);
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
      if (manualCheck) setSurface('details');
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

  useEffect(() => {
    if (!request) return;
    void bridge.updateSnapshot().then(setState).catch(reason => setUiError(String(reason)));
    setSurface('details');
  }, [bridge, request]);

  const hide = (dismiss: boolean, later = false) => {
    if (later) setManual(false);
    setSurface(null);
    collapsed.current = state.phase === 'downloading';
    if (version && (dismiss || later)) {
      try { localStorage.setItem(`terminal-update:${version}`, String(later ? Date.now() + REMINDER : Number.MAX_SAFE_INTEGER)); } catch { /* session still suppresses the card */ }
      if (later) setReminder(value => value + 1);
    }
  };

  const phaseLabel: Record<UpdateSnapshot['phase'], string> = {
    idle: state.information || '可以手动检查新版本。', checking: '正在检查更新…', available: '新版本可用',
    downloading: '正在下载安装包…', downloaded: '安装包已下载并通过签名校验', installing: '正在启动安装程序…',
    error: state.stage === 'install' ? '安装失败' : state.stage === 'download' ? '下载失败' : '检查失败',
  };
  const percent = state.total ? Math.min(100, Math.round(state.transferred / state.total * 100)) : null;
  const download = state.phase === 'available' || (state.phase === 'error' && state.stage === 'download');
  const install = state.phase === 'downloaded' || (state.phase === 'error' && state.stage === 'install');
  const details = surface === 'details';
  const releases = () => void bridge.openReleases().catch(error => setUiError(String(error)));
  return <>
    <button className="version-button" aria-label={`版本 v${state.current} 与更新`} onClick={() => { setSurface('details'); setUiError(''); }}>
      <Icon name="update" size={14}/> <span>v{state.current}</span>{badge && <span className="update-dot" aria-label="有可用更新"/>}
    </button>
    {surface && createPortal(<aside className={`update-surface ${details ? 'update-details' : ''}`} aria-label={details ? '更新详情' : '更新提醒'}>
      <div className="update-top">
        <span className="update-glyph"><Icon name="update" size={19}/></span>
        <div><h2>{details ? '应用更新' : state.phase === 'downloaded' ? '更新已就绪' : '发现新版本'}</h2>
          <p>Terminal {version ? `v${version}` : `v${state.current}`}</p></div>
        <IconButton icon="close" label={state.phase === 'downloading' ? '收起下载' : '关闭更新'} onClick={() => hide(!details && state.phase === 'available')}/>
      </div>
      <p role="status" className={state.phase === 'error' ? 'update-status error' : 'update-status'}>{phaseLabel[state.phase]}</p>
      {state.error && <p className="error">{state.error}</p>}
      {uiError && <p className="error">{uiError}</p>}
      {state.phase === 'downloading' && <div className="download-progress">
        <progress aria-label="下载进度" max={100} value={percent ?? undefined}/>
        <span>{formatBytes(state.transferred)}{state.total ? ` / ${formatBytes(state.total)} · ${percent}%` : ''}</span>
      </div>}
      {state.notes && hasUpdate && (details ? <div className="release-notes"><h3>更新内容</h3><div>{state.notes}</div></div>
        : state.phase === 'available' && <p className="release-summary">{state.notes.split('\n').filter(Boolean).slice(0, 2).join(' ').slice(0, 150)}</p>)}
      {details && state.information && state.phase !== 'idle' && <p className="muted">{state.information}</p>}
      <div className="update-actions">
        {details && state.releases && <button onClick={releases}><Icon name="link"/> GitHub Releases</button>}
        {!details && <button onClick={() => setSurface('details')}>查看详情</button>}
        {!details && state.phase === 'available' && <button onClick={() => hide(false, true)}>稍后提醒</button>}
        {state.phase === 'downloading' && <button disabled={!cancelReady} onClick={() => void act('cancel')}>取消下载</button>}
        {download && <button className="primary" onClick={() => void act('download')}>{state.stage === 'download' ? '重试下载' : '下载更新'}</button>}
        {install && <button className="primary" onClick={() => void act('install')}>{state.stage === 'install' ? '重试安装' : '退出并安装'}</button>}
        {details && state.available && !busy && !install && state.stage !== 'download' && <button className={download ? undefined : 'primary'} onClick={() => void act('check')}>{state.stage === 'check' ? '重试检查' : '检查更新'}</button>}
      </div>
    </aside>, document.getElementById('root')!)}
  </>;
}
