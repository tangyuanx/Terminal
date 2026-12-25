import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { CSSProperties, DragEvent, PointerEvent as ReactPointerEvent } from 'react';
import { bridge, type ArchivePreview } from './bridge';
import { ConnectionForm, defaultWindowTopmostShortcut, Dialog, SettingsForm, shortcutBinding } from './Forms';
import { Icon, IconButton } from './icons';
import { fuzzy, makeTab, paneCount, newId } from './panes';
import { Pane } from './panes';
import type { Layout, Tab } from './panes';
import type { Bootstrap, GroupEdit, LocalShell, Profile, ProfileCatalog, Target } from './types';
import { FileDrawer, saveDownload } from './FileDrawer';
import { Updates } from './Updates';
import { DeliveryAuthorization, revokeToolsDelivery } from './DeliveryAuthorization';
import { localShellOptions, useTerminalSettings } from './terminalSettings';

const TerminalPane = lazy(() => import('./TerminalPane').then(module => ({ default: module.TerminalPane })));

type Modal = { type: 'direct'; pane: Pane; tab: string }
  | { type: 'save' | 'edit' | 'duplicate'; profile?: Profile; group?: string }
  | { type: 'delete'; profile: Profile }
  | { type: 'settings'; section?: 'terminal' | 'highlight' | 'logs' | 'hosts' | 'snippets' | 'keys' | 'about' };

const layouts: { id: Layout; icon: string; label: string }[] = [
  { id: 1, icon: 'one', label: '单窗格' }, { id: 2, icon: 'columns', label: '左右分屏' },
  { id: 3, icon: 'rows', label: '上下分屏' }, { id: 5, icon: 'columns', label: '三分屏' }, { id: 4, icon: 'four', label: '四分屏' },
];

function PaneFooter({ pane }: { pane: Pane }) {
  const state = useSyncExternalStore(pane.subscribe, pane.snapshot);
  return <span className="footer-connection"><span className={`connection-dot ${state.status}`}/>{
    state.status === 'empty' ? '本地工作区' : state.status === 'connecting' ? '正在连接'
      : state.target?.local ? `本地 · ${state.target.connection.name}${state.status === 'connected' ? '' : ' 已断开'}`
      : state.status === 'connected' ? 'SSH 已连接' : 'SSH 已断开'
  }</span>;
}

function Divider({ axis, value, change }: { axis: 'horizontal' | 'vertical'; value: number; change: (percent: number) => void }) {
  const coordinate = (event: ReactPointerEvent<HTMLDivElement>) => {
    const bounds = event.currentTarget.parentElement?.getBoundingClientRect();
    if (!bounds) return;
    const number = axis === 'horizontal' ? (event.clientX - bounds.left) / bounds.width : (event.clientY - bounds.top) / bounds.height;
    change(Math.max(22, Math.min(78, number * 100)));
  };
  return <div role="separator" aria-label={axis === 'horizontal' ? '左右分屏分割线' : '上下分屏分割线'} aria-orientation={axis === 'horizontal' ? 'vertical' : 'horizontal'}
    aria-valuemin={22} aria-valuemax={78} aria-valuenow={Math.round(value)} tabIndex={0} className={`divider ${axis}`}
    onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); coordinate(event); }}
    onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) coordinate(event); }}
    onKeyDown={event => {
      const negative = axis === 'horizontal' ? 'ArrowLeft' : 'ArrowUp';
      const positive = axis === 'horizontal' ? 'ArrowRight' : 'ArrowDown';
      if (event.key === negative || event.key === positive) {
        event.preventDefault();
        change(Math.max(22, Math.min(78, value + (event.key === negative ? -3 : 3))));
      }
    }}/>;
}

function SessionSidebar({
  profiles, groupNames, connect, edit, openBackgroundMenu, drag, collapsed, setCollapsed, dropGroup, dragOverGroup, dragLeaveGroup, onDropGroup,
  startGroup, deleteGroup, groupForm, header, local, children,
}: {
  profiles: Profile[];
  groupNames: string[];
  connect: (profile: Profile) => void;
  edit: (modal: Modal) => void;
  openBackgroundMenu: (x: number, y: number) => void;
  drag: (event: DragEvent, profile: Profile) => void;
  collapsed: Set<string>;
  setCollapsed: React.Dispatch<React.SetStateAction<Set<string>>>;
  dropGroup?: string;
  dragOverGroup: (event: DragEvent, group: string) => void;
  dragLeaveGroup: (event: DragEvent, group: string) => void;
  onDropGroup: (event: DragEvent, group: string) => Promise<void>;
  startGroup: (from?: string) => void;
  deleteGroup: (name: string) => void;
  groupForm: React.ReactNode;
  header: React.ReactNode;
  local: React.ReactNode;
  children: React.ReactNode;
}) {
  const [menu, setMenu] = useState<{ type: 'group' | 'profile'; id: string } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const groups = new Map<string, Profile[]>(groupNames.map(name => [name, []]));
  for (const profile of profiles) {
    const group = profile.group;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)?.push(profile);
  }
  if (!groups.get('')?.length) groups.delete('');
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    document.addEventListener('click', close);
    return () => document.removeEventListener('click', close);
  }, [menu]);
  const groupKeys = [...groups.keys()].map(group => group || '未分组');
  const allCollapsed = groupKeys.length > 0 && groupKeys.every(key => collapsed.has(key));
  const toggleAll = () => setCollapsed(previous => {
    const next = new Set(previous);
    const expand = groupKeys.every(key => previous.has(key));
    for (const key of groupKeys) {
      if (expand) next.delete(key);
      else next.add(key);
    }
    return next;
  });
  return <>
    {header}
    <div className="sidebar-list" onContextMenu={event => {
      if (event.target !== event.currentTarget && !(event.target instanceof Element && event.target.matches('.sidebar-empty'))) return;
      event.preventDefault();
      setMenu(null);
      openBackgroundMenu(event.clientX, event.clientY);
    }}>
      {local}
      <div className="group-toolbar">
        <span>会话分组</span>
        <div>
          <IconButton icon="plus" label="新建分组" onClick={() => { setMenu(null); startGroup(); }}/>
          {groups.size > 0 && <button type="button" onClick={toggleAll}>
            <Icon name={allCollapsed ? 'expand-all' : 'collapse-all'} size={12}/>
            {allCollapsed ? '全部展开' : '全部折叠'}
          </button>}
        </div>
      </div>
      {groupForm}
      {[...groups].map(([group, entries]) => {
        const collapseKey = group || '未分组';
        const expanded = !collapsed.has(collapseKey);
        const toggle = () => setCollapsed(previous => {
          const next = new Set(previous);
          if (next.has(collapseKey)) next.delete(collapseKey);
          else next.add(collapseKey);
          return next;
        });
        const add = () => { setMenu(null); edit({ type: 'save', group }); };
        const openMenu = () => setMenu({ type: 'group', id: group });
        return <section key={group} className={`session-group ${dropGroup === group ? 'group-drop' : ''}`}
          onDragOver={group ? event => dragOverGroup(event, group) : undefined}
          onDragLeave={group ? event => dragLeaveGroup(event, group) : undefined}
          onDrop={group ? event => { void onDropGroup(event, group); } : undefined}>
          <div className="group-heading" onContextMenu={group ? event => { event.preventDefault(); openMenu(); } : undefined}>
            <button className="group-label" aria-expanded={expanded} aria-haspopup={group ? 'menu' : undefined} onClick={toggle}
              onKeyDown={event => {
                if (group && (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) {
                  event.preventDefault(); openMenu();
                }
              }}>
              <Icon name="chevron" size={12}/>
              <span className="group-title">{group || '未分组'}</span><small className="group-count">{entries.length}</small>
            </button>
            {group && <button type="button" className="icon-button group-add" title="新建会话到此分组"
              aria-label={`新建会话到「${group}」`} onClick={add}><Icon name="plus" size={14}/></button>}
            {menu?.type === 'group' && menu.id === group && <div className="profile-menu group-menu" role="menu" aria-label={`管理分组 ${group}`}
              onKeyDown={event => {
                if (event.key === 'Escape') {
                  event.currentTarget.parentElement?.querySelector<HTMLButtonElement>('.group-label')?.focus();
                  setMenu(null);
                } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault();
                  const entries = Array.from(event.currentTarget.querySelectorAll('button'));
                  const current = entries.findIndex(entry => entry === document.activeElement);
                  const step = event.key === 'ArrowDown' ? 1 : -1;
                  entries[(current + step + entries.length) % entries.length]?.focus();
                }
              }}>
              <button role="menuitem" autoFocus onClick={add}><Icon name="plus"/>新建会话到此分组</button>
              <button role="menuitem" onClick={event => {
                event.currentTarget.closest('.group-heading')?.querySelector<HTMLButtonElement>('.group-label')?.focus();
                toggle(); setMenu(null);
              }}><Icon name={expanded ? 'chevron' : 'down'}/>{expanded ? '折叠分组' : '展开分组'}</button>
              <button role="menuitem" onClick={() => { setMenu(null); startGroup(group); }}><Icon name="edit"/>重命名分组</button>
              <button className="error" role="menuitem" onClick={() => { setMenu(null); deleteGroup(group); }}><Icon name="trash"/>删除分组</button>
            </div>}
          </div>
          {expanded && <div className="group-items">
            {!entries.length && <div className="group-empty">
              <span>暂无会话</span><button className="btn sm" type="button" onClick={add}>新建会话到此分组</button>
            </div>}
            {entries.map(profile => <div key={profile.id} className={`profile-wrap ${selected === profile.id ? 'selected' : ''}`}>
            <button className="profile-row" draggable onDragStart={event => drag(event, profile)} title={`双击连接 ${profile.name}`}
              onClick={() => setSelected(profile.id)} onDoubleClick={() => connect(profile)}
              onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); connect(profile); } }}
              onContextMenu={event => { event.preventDefault(); setMenu({ type: 'profile', id: profile.id }); }}>
              <span className="profile-icon"><Icon name="server" size={15}/></span><span className="profile-text"><strong>{profile.name}</strong><small>{profile.username}@{profile.host}</small></span>
            </button>
            <button className="icon-button profile-more" aria-label={`管理 ${profile.name}`} aria-expanded={menu?.type === 'profile' && menu.id === profile.id}
              onClick={event => { event.stopPropagation(); setMenu(value => value?.type === 'profile' && value.id === profile.id ? null : { type: 'profile', id: profile.id }); }}><Icon name="more"/></button>
            {menu?.type === 'profile' && menu.id === profile.id && <div className="profile-menu">
              <button onClick={() => connect(profile)}><Icon name="bolt"/> 连接</button>
              <button onClick={() => edit({ type: 'edit', profile })}><Icon name="edit"/> 编辑</button>
              <button onClick={() => edit({ type: 'duplicate', profile })}><Icon name="copy"/> 复制</button>
              <button className="error" onClick={() => edit({ type: 'delete', profile })}><Icon name="trash"/> 删除</button>
            </div>}
          </div>)}</div>}
        </section>;
      })}
      {!groups.size && <p className="sidebar-empty">还没有保存的会话</p>}
      {children}
    </div>
  </>;
}

type Theme = 'system' | 'dark' | 'light';
type Drawer = 'hosts' | 'files';
type DragItem = { kind: 'host'; profile: Profile } | { kind: 'pane'; pane: Pane } | { kind: 'tab'; tab: Tab };
type Zone = 'left' | 'right' | 'top' | 'bottom' | 'center';
type PersistedTarget = { profile: string } | { local: LocalShell } | { connection: Target['connection'] };
type SavedLayout = { id: string; title: string; layout: Layout; horizontal: number; vertical: number; targets: (PersistedTarget | null)[] };
type RestoredTab = SavedLayout & { active: number };
type LegacyWorkspace = Omit<SavedLayout, 'targets'> & { profiles: (string | null)[] };
type Menu = { x: number; y: number; tab?: Tab; sidebar?: true };
type Command = { icon: string; title: string; detail?: string; run: () => void };

function preference<T>(name: string, fallback: T): T {
  try {
    const value = localStorage.getItem(`terminal.${name}`);
    return value === null ? fallback : JSON.parse(value) as T;
  } catch { return fallback; }
}

function localTarget(shell: LocalShell): Target {
  const option = localShellOptions.find(item => item.value === shell);
  const name = navigator.userAgent.includes('Windows') ? option?.label ?? '本机 Shell' : '本机 Shell';
  return { local: shell, connection: { name, host: '', port: 22, username: '', auth: 'password', keyPath: '' } };
}

function persistTarget(target?: Target): PersistedTarget | null {
  if (!target) return null;
  if (target.savedId) return { profile: target.savedId };
  if (target.local) return { local: target.local };
  return { connection: target.connection };
}

function restoreTarget(target: PersistedTarget | null, profiles: Profile[]): Target | undefined {
  if (!target) return;
  if ('local' in target) return localTarget(target.local);
  if ('connection' in target) return { connection: target.connection };
  const profile = profiles.find(candidate => candidate.id === target.profile);
  if (profile) return { savedId: profile.id, connection: profile };
}

function restoreTabs(profiles: Profile[]) {
  if (!preference('restoreEnabled', true)) return [];
  const restored = preference<RestoredTab[]>('openTabs', []).filter(item => Array.isArray(item.targets) && item.targets.length === paneCount(item.layout)).slice(0, 24);
  return restored.map(item => {
    const panes = item.targets.map(target => {
      const pane = new Pane(bridge);
      const restored = restoreTarget(target, profiles);
      if (restored) pane.restore(restored);
      return pane;
    });
    return { ...makeTab(bridge, item.title), ...item, panes, active: Math.max(0, Math.min(item.active, panes.length - 1)) };
  });
}

function directTarget(input: string): Target | undefined {
  const match = /^([^@\s]+)@(\[[0-9a-f:]+\]|[^:\s@]+)(?::(\d{1,5}))?$/i.exec(input.trim());
  if (!match) return;
  const [, username, address, explicitPort] = match;
  const port = explicitPort ? Number(explicitPort) : 22;
  if (!port || port > 65535) return;
  const host = address.replace(/^\[|\]$/g, '');
  return { connection: { name: address, host, username, port, auth: 'password', keyPath: '' } };
}

function TabFace({ tab, active }: { tab: Tab; active: boolean }) {
  const state = useSyncExternalStore(
    changed => {
      const cleanup = tab.panes.map(pane => pane.subscribe(changed));
      return () => cleanup.forEach(dispose => dispose());
    },
    () => {
      const states = tab.panes.map(pane => pane.snapshot());
      const alert = states.some(item => item.unreadAlert || item.status === 'error');
      const disconnected = states[tab.active].status === 'closed' || states[tab.active].status === 'error';
      return (alert ? 1 : 0) + (disconnected ? 2 : 0);
    },
  );
  const showAlert = !active && (state & 1) !== 0;
  const disconnected = (state & 2) !== 0;
  return <><span className="tab-ico"><Icon name="terminal" size={14}/></span>
    <span className="tab-t" id={`tab-title-${tab.id}`}>{tab.title}</span>
    {showAlert && <span className="tab-dot" aria-hidden="true"/>}
    {disconnected && <span className="tab-off" aria-hidden="true"/>}
    <span id={`tab-status-${tab.id}`} hidden>{[showAlert && '有错误', disconnected && '已断开'].filter(Boolean).join('，')}</span></>;
}

function Palette({ mode, left, commands, close, direct }: {
  mode: 'all' | 'connect'; left: number; commands: Command[]; close: () => void;
  direct: (target: Target) => void;
}) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const hostsOnly = query.startsWith('@');
  const target = directTarget(query);
  const choices = commands.filter(item => (!hostsOnly || item.icon === 'server')
    && fuzzy(`${item.title} ${item.detail ?? ''}`, hostsOnly ? query.slice(1) : query));
  if (target) choices.unshift({ icon: 'bolt', title: `连接 ${query.trim()}`, run: () => direct(target) });
  const select = (item?: Command) => { if (item) { close(); item.run(); } };
  const body = <section role="dialog" aria-label={mode === 'all' ? '命令面板' : '快捷连接'}
    className={`pal ${mode === 'connect' ? 'anchored' : ''}`} style={mode === 'connect' ? { left } : undefined}>
    <label className="pal-in"><Icon name="search" size={16}/><input autoFocus aria-label="输入命令或连接地址"
      placeholder={mode === 'all' ? '搜索命令，输入 @ 仅查找主机…' : '连接到主机或输入 user@host[:port]…'}
      value={query} onChange={event => { setQuery(event.target.value); setIndex(0); }}
      onKeyDown={event => {
        if (event.key === 'Escape') { event.stopPropagation(); close(); }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          setIndex(value => Math.max(0, Math.min(choices.length - 1, value + (event.key === 'ArrowDown' ? 1 : -1))));
        }
        if (event.key === 'Enter') select(choices[index]);
      }}/></label>
    <div className="pal-list">{choices.map((item, i) => <button className={`mi ${i === index ? 'sel' : ''}`} key={item.title} onClick={() => select(item)}
      ref={element => { if (i === index) element?.scrollIntoView({ block: 'nearest' }); }}>
      <span className="ico"><Icon name={item.icon}/></span><span className="lbl">{item.title}</span><span className="sub">{item.detail}</span>
    </button>)}{!choices.length && <div className="pal-empty">没有匹配项</div>}</div>
    <div className="pal-foot"><span>↑ ↓ 选择</span><span>Enter 确定</span><span>Esc 关闭</span></div>
  </section>;
  return mode === 'all' ? <div className="pal-bg" onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>{body}</div> : body;
}

export function Workspace({ initial }: { initial: Bootstrap }) {
  const [{ groups, profiles }, setCatalog] = useState<ProfileCatalog>(initial);
  const profileWrite = useRef(false);
  const [profileBusy, setProfileBusy] = useState(false);
  const [groupForm, setGroupForm] = useState<{ from?: string; name: string; error?: string } | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState(() => new Set(preference<string[]>('collapsedGroups', [])));
  useEffect(() => { localStorage.setItem('terminal.collapsedGroups', JSON.stringify([...collapsedGroups])); }, [collapsedGroups]);
  const [tabs, setTabs] = useState<Tab[]>(() => {
    const restored = restoreTabs(initial.profiles);
    return restored.length ? restored : [makeTab(bridge, '工作区')];
  });
  const [tabId, setTabId] = useState(() => preference('activeTab', tabs[0].id));
  const [restore, setRestore] = useState(() => tabs.some(tab => tab.panes.some(pane => pane.snapshot().status === 'closed')));
  const [drawer, setDrawer] = useState<Drawer | null>(null);
  const [pinned, setPinned] = useState(() => preference('pinned', false));
  const [statusVisible, setStatusVisible] = useState(() => preference('statusbar', true));
  const [dim, setDim] = useState(() => preference('dim', true));
  const [restoreEnabled, setRestoreEnabled] = useState(() => preference('restoreEnabled', true));
  const [updateRequest, requestUpdate] = useState(0);
  const [theme, setTheme] = useState<Theme>(() => preference('theme', 'system'));
  const [systemTheme, setSystemTheme] = useState<'dark' | 'light'>(() => matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  const [modal, setModal] = useState<Modal | null>(null);
  const [palette, setPalette] = useState<'all' | 'connect' | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [rename, setRename] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [formError, setFormError] = useState('');
  const [message, setMessage] = useState('');
  const [alwaysOnTop, setAlwaysOnTop] = useState<boolean | null>(null);
  const [topmostPending, setTopmostPending] = useState(false);
  const topmostBusy = useRef(false);
  const [downloadDirectory, setDownloadDirectory] = useState<string | null>(null);
  const [choosingDirectory, setChoosingDirectory] = useState(false);
  const directoryPickerBusy = useRef(false);
  const { settings, save: saveSettings, adjustFont, flush: flushSettings } = useTerminalSettings(initial.settings, setMessage);
  const [saved, setSaved] = useState<SavedLayout[]>(() => preference<(SavedLayout | LegacyWorkspace)[]>('workspaces', [])
    .map(item => 'targets' in item ? item : { ...item, targets: item.profiles.map(id => id ? { profile: id } : null) }));
  const [log, setLog] = useState<{ title: string; text: string; id?: string; archive?: ArchivePreview; view: 'archive' | 'buffer'; loading?: boolean; error?: string } | null>(null);
  const [sftpLocation, setSftpLocation] = useState<{ path: string; pane: Pane; id: string }>();
  const [workspacesCollapsed, setWorkspacesCollapsed] = useState(() => preference('workspacesCollapsed', false));
  useEffect(() => { localStorage.setItem('terminal.workspacesCollapsed', JSON.stringify(workspacesCollapsed)); }, [workspacesCollapsed]);
  const [workspaceName, setWorkspaceName] = useState<string | null>(null);
  const [workspaceEdit, setWorkspaceEdit] = useState<string>();
  const [droppedFiles, setDroppedFiles] = useState<{ pane: Pane; id: string; files: File[] }>();
  const [transferPanes, setTransferPanes] = useState<Set<Pane>>(new Set());
  type Drop = { pane: string; zone: Zone } | { group: string } | 'titlebar' | null;
  const [drop, renderDrop] = useState<Drop>(null);
  const dropTarget = useRef<Drop>(null);
  const setDrop = (value: Drop) => { dropTarget.current = value; renderDrop(value); };
  const [snippets, setSnippets] = useState<{ name: string; text: string }[]>(() => preference('snippets', []));
  const [keys, setKeys] = useState<Record<string, string>>(() => preference('keys', {}));
  const topmostShortcut = shortcutBinding(keys, 'alwaysOnTop', defaultWindowTopmostShortcut);
  const addButton = useRef<HTMLButtonElement>(null);
  const drag = useRef<DragItem | null>(null);
  const tab = tabs.find(item => item.id === tabId) ?? tabs[0];
  const activePane = tab.panes[tab.active];
  const selectedPane = modal?.type === 'settings' ? undefined : activePane;
  const activeState = useSyncExternalStore(activePane.subscribe, activePane.snapshot);
  const resolvedTheme = theme === 'system' ? systemTheme : theme;

  const syncWindowTopmost = async (restore: boolean) => {
    if (initial.hiddenSmoke || topmostBusy.current) return;
    topmostBusy.current = true;
    setTopmostPending(true);
    try {
      const saved = preference<unknown>('alwaysOnTop', null);
      const enabled = restore ? (typeof saved === 'boolean' ? saved : undefined) : !(await bridge.windowAlwaysOnTop());
      const actual = await bridge.windowAlwaysOnTop(enabled);
      setAlwaysOnTop(actual);
      if (!restore) localStorage.setItem('terminal.alwaysOnTop', JSON.stringify(actual));
    } catch (reason) {
      setMessage(`无法${restore ? '恢复' : '切换'}窗口置顶：${String(reason)}`);
      setAlwaysOnTop(await bridge.windowAlwaysOnTop().catch(() => null));
    } finally {
      topmostBusy.current = false;
      setTopmostPending(false);
    }
  };
  const toggleWindowTopmost = () => { void syncWindowTopmost(false); };
  const chooseDownloadDirectory = async () => {
    if (directoryPickerBusy.current) return;
    directoryPickerBusy.current = true;
    setChoosingDirectory(true);
    try {
      const directory = await bridge.chooseDownloadDirectory();
      if (directory !== null) setDownloadDirectory(directory);
    } catch (reason) {
      setMessage(`无法选择下载目录：${String(reason)}`);
    } finally {
      directoryPickerBusy.current = false;
      setChoosingDirectory(false);
    }
  };

  useLayoutEffect(() => {
    selectedPane?.setSelected(true);
    return () => selectedPane?.setSelected(false);
  }, [selectedPane]);
  useEffect(() => { void bridge.ready(initial.hiddenSmoke).catch(reason => setMessage(String(reason))); }, []);
  useEffect(() => { void syncWindowTopmost(true); }, []);
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const change = () => setSystemTheme(media.matches ? 'dark' : 'light');
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme;
  }, [resolvedTheme]);
  useEffect(() => {
    for (const [key, value] of Object.entries({ pinned, statusbar: statusVisible, theme, dim, restoreEnabled, workspaces: saved, snippets, keys })) {
      localStorage.setItem(`terminal.${key}`, JSON.stringify(value));
    }
  }, [pinned, statusVisible, theme, dim, restoreEnabled, saved, snippets, keys]);
  useEffect(() => {
    const persist = () => {
      const state: RestoredTab[] = tabs.map(({ id, title, layout, active, horizontal, vertical, panes }) => ({
        id, title, layout, active, horizontal, vertical,
        targets: panes.map(pane => persistTarget(pane.snapshot().target)),
      }));
      localStorage.setItem('terminal.openTabs', JSON.stringify(state));
      localStorage.setItem('terminal.activeTab', JSON.stringify(tabId));
    };
    persist();
    const detach = tabs.flatMap(item => item.panes.map(pane => pane.subscribe(persist)));
    return () => detach.forEach(dispose => dispose());
  }, [tabs, tabId]);
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(''), 3500);
    return () => clearTimeout(timer);
  }, [message]);

  const patch = (id: string, fields: Partial<Tab>) => {
    setTabs(values => values.map(value => value.id === id
      && Object.entries(fields).some(([key, next]) => value[key as keyof Tab] !== next) ? { ...value, ...fields } : value));
  };
  const launch = (pane: Pane, target: Target) => pane.start(target);
  const profileTarget = (profile: Profile): Target => ({ savedId: profile.id, connection: profile });
  const newTab = (target?: Target) => {
    if (target && tabs.length === 1 && tab.title === '工作区' && tab.panes.length === 1 && !activePane.snapshot().target) {
      patch(tab.id, { title: target.connection.name });
      launch(activePane, target);
      return;
    }
    const added = makeTab(bridge, target?.connection.name || '工作区');
    setTabs(values => [...values, added]);
    setTabId(added.id);
    if (target) launch(added.panes[0], target);
  };
  const closeTabs = (closing: Tab[]) => {
    const remaining = tabs.filter(item => !closing.includes(item));
    closing.forEach(item => item.panes.forEach(pane => pane.clear()));
    setTransferPanes(values => new Set([...values].filter(pane => !closing.some(item => item.panes.includes(pane)))));
    if (!remaining.length) remaining.push(makeTab(bridge, '工作区'));
    if (!remaining.includes(tab)) setTabId(remaining[Math.min(tabs.indexOf(tab), remaining.length - 1)].id);
    setTabs(remaining);
  };
  const setLayout = (layout: Layout) => {
    const count = paneCount(layout);
    if (count < tab.panes.length) {
      setMessage('请先关闭或分离多余的窗格');
      return;
    }
    const panes = [...tab.panes];
    while (panes.length < count) panes.push(new Pane(bridge));
    patch(tab.id, { layout, panes, zoom: false, broadcast: panes.length > 1 && tab.broadcast });
  };
  const showUpdate = () => requestUpdate(value => value + 1);
  const showLog = (pane: Pane) => {
    const id = pane.archiveId();
    const title = pane.snapshot().target?.connection.name || 'terminal';
    setLog({ title, text: pane.log(), id, view: 'buffer', loading: Boolean(id) });
    if (id) void bridge.archivePreview(id).then(archive => {
      setLog(current => current?.id === id && current ? { ...current, archive: archive ?? undefined,
        loading: false, view: archive?.files ? 'archive' : 'buffer' } : current);
    }).catch(reason => setLog(current => current?.id === id && current ? { ...current, loading: false, error: String(reason) } : current));
  };
  const createRule = (text: string) => {
    const pattern = text.trim().slice(0, 128).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!pattern || settings.rules.length >= 64) return;
    void saveSettings(current => {
      if (current.rules.length >= 64) throw new Error('最多可保存 64 条高亮规则');
      return { ...current, rules: [...current.rules, { enabled: true, pattern, regex: true, color: '#6ab7e8', scope: 'word' }] };
    }).then(() => setMessage('已添加高亮规则')).catch(reason => setMessage(String(reason)));
  };
  const toggleDrawer = (kind: Drawer) => setDrawer(value => value === kind ? null : kind);
  const writeProfiles = async (write: () => Promise<void>) => {
    if (profileWrite.current) throw new Error('正在保存，请稍后重试');
    profileWrite.current = true;
    setProfileBusy(true);
    try { await write(); }
    finally { profileWrite.current = false; setProfileBusy(false); }
  };
  const startGroup = (from?: string) => {
    if (!profileWrite.current) setGroupForm({ from, name: from ?? '' });
  };
  const closeGroup = () => {
    if (!profileWrite.current) setGroupForm(null);
  };
  const editGroup = (edit: GroupEdit) => writeProfiles(async () => {
    const next = await bridge.editGroup(edit);
    setCatalog(next);
    setCollapsedGroups(previous => {
      const collapsed = new Set(previous);
      collapsed.delete(edit.name);
      if (edit.action === 'rename' && collapsed.delete(edit.from)) collapsed.add(edit.name);
      return collapsed;
    });
    setGroupForm(current => edit.action !== 'delete' || current?.from === edit.name ? null : current);
  });
  const saveGroup = () => {
    if (!groupForm || profileWrite.current) return;
    const name = groupForm.name.trim();
    if (groupForm.from === name) { closeGroup(); return; }
    setGroupForm({ ...groupForm, error: undefined });
    void editGroup(groupForm.from ? { action: 'rename', from: groupForm.from, name } : { action: 'create', name })
      .catch(error => setGroupForm(current => current && { ...current, error: String(error) }));
  };
  const beginRename = (item: Tab) => { setRenameValue(item.title); setRename(item.id); setMenu(null); };
  const endRename = (id: string) => {
    if (renameValue.trim()) patch(id, { title: renameValue.trim() });
    setRename(null);
  };
  const relayout = (item: Tab, panes: Pane[], active: Pane, vertical = false): Tab => ({
    ...item, panes, active: Math.max(0, panes.indexOf(active)), zoom: false, broadcast: panes.length > 1 && item.broadcast,
    layout: panes.length === 1 ? 1 : panes.length === 2 ? vertical ? 3 : 2 : panes.length === 3 ? 5 : 4,
  });
  const removePane = (pane: Pane) => {
    if (tab.panes.length === 1) { closeTabs([tab]); return; }
    const rest = tab.panes.filter(item => item !== pane);
    pane.clear();
    setTransferPanes(values => new Set([...values].filter(item => item !== pane)));
    patch(tab.id, relayout(tab, rest, activePane, tab.layout === 3));
  };
  const beginDrag = (event: DragEvent, item: DragItem) => {
    setDrop(null);
    drag.current = item;
    event.dataTransfer.effectAllowed = item.kind === 'host' ? 'copyMove' : 'move';
    event.dataTransfer.setData('application/x-terminal-pane', item.kind);
  };
  const finishDrag = () => { drag.current = null; setDrop(null); };
  const groupDragOver = (event: DragEvent, group: string) => {
    const item = drag.current;
    if (item?.kind !== 'host') return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    setDrop(item.profile.group === group ? null : { group });
  };
  const groupDrop = async (event: DragEvent, group: string) => {
    const item = drag.current;
    if (item?.kind !== 'host') return;
    event.preventDefault();
    finishDrag();
    const { id, name, group: from } = item.profile;
    if (from === group) return;
    try {
      await writeProfiles(async () => {
        if (await bridge.moveProfile(id, from, group)) {
          setCatalog(current => ({ ...current, profiles: current.profiles.map(profile => profile.id === id ? { ...profile, group } : profile) }));
          setCollapsedGroups(previous => new Set([...previous].filter(value => value !== group)));
          setMessage(`已将「${name}」移至「${group}」`);
        }
      });
    } catch (error) {
      setMessage(`移动会话失败：${String(error)}`);
    }
  };
  const detach = (pane: Pane, source: Tab) => {
    if (source.panes.length === 1) { setTabId(source.id); return; }
    const added = { ...makeTab(bridge, pane.snapshot().target?.connection.name || '工作区'), panes: [pane] };
    const remaining = source.panes.filter(item => item !== pane);
    setTabs(items => [...items.map(item => item === source ? relayout(source, remaining, source.panes[source.active], source.layout === 3) : item), added]);
    setTabId(added.id);
  };
  const dropOnPane = (target: Pane, zone: Zone, item: DragItem) => {
    const index = tab.panes.indexOf(target);
    if (item.kind === 'pane') {
      const source = tabs.find(group => group.panes.includes(item.pane));
      if (!source || item.pane === target) return;
      setTabs(items => items.map(group => ({
        ...group,
        panes: group.panes.map(pane => pane === target ? item.pane : pane === item.pane ? target : pane),
      })));
      return;
    }
    if (item.kind === 'tab' && item.tab.id === tab.id) return;
    const incoming = item.kind === 'tab' ? item.tab.panes : zone === 'center' && !target.snapshot().target ? [target] : [new Pane(bridge)];
    const currentTarget = target.snapshot().target;
    const parked = zone === 'center' && incoming[0] !== target && currentTarget
      ? { ...makeTab(bridge, currentTarget.connection.name), panes: [target] } : undefined;
    const panes = [...tab.panes];
    panes.splice(index + (zone === 'right' || zone === 'bottom' ? 1 : 0), zone === 'center' ? 1 : 0, ...incoming);
    if (panes.length > 4) { setMessage('每个标签最多四个窗格'); return; }
    const updated = relayout(tab, panes, incoming[0], zone === 'top' || zone === 'bottom');
    setTabs(items => {
      const next = items.filter(group => item.kind !== 'tab' || group.id !== item.tab.id)
        .map(group => group.id === tab.id ? updated : group);
      if (parked) next.push(parked);
      return next;
    });
    if (item.kind === 'host') launch(incoming[0], profileTarget(item.profile));
  };
  const saveWorkspace = () => {
    if (!workspaceName?.trim()) return;
    const title = workspaceName.trim();
    if (workspaceEdit) setSaved(values => values.map(item => item.id === workspaceEdit ? { ...item, title } : item));
    else setSaved(values => [...values, { id: newId(), title, layout: tab.layout, horizontal: tab.horizontal, vertical: tab.vertical,
      targets: tab.panes.map(pane => persistTarget(pane.snapshot().target)) }]);
    setWorkspaceName(null);
    setWorkspaceEdit(undefined);
  };
  const openWorkspace = (item: SavedLayout) => {
    const added = { ...makeTab(bridge, item.title), ...item, id: newId(), panes: item.targets.map(() => new Pane(bridge)) };
    setTabs(values => [...values, added]);
    setTabId(added.id);
    item.targets.forEach((value, index) => {
      const target = restoreTarget(value, profiles);
      if (target) launch(added.panes[index], target);
    });
  };

  const quick = () => { setMenu(null); setPalette('connect'); };
  const direct = (pane = activePane) => setModal({ type: 'direct', pane, tab: tab.id });
  const zoom = () => { if (tab.panes.length > 1) patch(tab.id, { zoom: !tab.zoom }); };
  const openSettings = (section?: Extract<Modal, { type: 'settings' }>['section']) => setModal({ type: 'settings', section });
  const settingsSections: Command[] = [
    { icon: 'sparkle', title: '高亮规则', run: () => openSettings('highlight') },
    { icon: 'settings', title: '设置', run: () => openSettings('terminal') },
    { icon: 'update', title: '关于与更新', run: () => openSettings('about') },
  ];
  const hostCommands: Command[] = profiles.map(profile => ({
    icon: 'server', title: profile.name, detail: `${profile.username}@${profile.host}:${profile.port}`, run: () => newTab(profileTarget(profile)),
  }));
  const workspaceCommands: Command[] = saved.map(item => ({ icon: 'four', title: item.title, run: () => openWorkspace(item) }));
  const isWindows = navigator.userAgent.includes('Windows');
  const localCommands: Command[] = (isWindows ? localShellOptions : localShellOptions.slice(0, 1)).map(option => {
    const target = localTarget(option.value);
    return { icon: 'terminal', title: target.connection.name, detail: 'alias' in option ? option.alias : undefined, run: () => newTab(target) };
  });
  const defaultLocalTarget = localTarget(isWindows ? settings.defaultLocalShell : 'powershell');
  const newLocalCommands: Command[] = isWindows ? [
    { icon: 'terminal', title: '新建本地终端', run: () => newTab(defaultLocalTarget) },
    ...localCommands,
  ] : localCommands;
  const commandList: Command[] = [
    ...newLocalCommands, ...hostCommands, ...workspaceCommands,
    { icon: 'bolt', title: '临时直连', run: () => direct() },
    ...snippets.map(item => ({ icon: 'terminal', title: item.name, detail: item.text, run: () => activePane.write(item.text) })),
    ...layouts.map(layout => ({ icon: layout.icon, title: layout.label, run: () => setLayout(layout.id) })),
    { icon: 'rows', title: '新建空白标签页', run: () => newTab() },
    ...(!initial.hiddenSmoke ? [{
      icon: 'pin', title: alwaysOnTop ? '取消窗口置顶' : '开启窗口置顶', detail: topmostShortcut, run: toggleWindowTopmost,
    }] : []),
    ...(isWindows && activeState.status === 'connected' ? [{
      icon: 'close', title: '撤销此窗格的后台投递授权', run: () => {
        const instance = activePane.deliveryInstance();
        if (instance) void revokeToolsDelivery(instance)
          .then(revoked => setMessage(revoked ? '已撤销此窗格的后台投递授权' : '此窗格没有后台投递授权'))
          .catch(reason => setMessage(String(reason)));
      },
    }] : []),
    ...settingsSections,
  ];
  const bindings = useRef<(event: KeyboardEvent) => void>(() => undefined);
  bindings.current = event => {
    if (event.defaultPrevented || event.isComposing || modal) return;
    const key = event.key.length === 1 ? event.key.toUpperCase() : event.key;
    const combination = [event.ctrlKey || event.metaKey ? 'Ctrl' : '', event.altKey ? 'Alt' : '', event.shiftKey ? 'Shift' : '', key].filter(Boolean).join('+');
    const shortcuts: [string, string, () => void][] = [
      ['connect', 'Ctrl+Shift+T', quick], ['commands', 'Ctrl+Shift+P', () => setPalette('all')],
      ['sidebar', 'Ctrl+B', () => toggleDrawer('hosts')], ['files', 'Ctrl+Shift+E', () => toggleDrawer('files')],
      ['zoom', 'Ctrl+Shift+Z', zoom], ['settings', 'Ctrl+,', () => openSettings()],
      ['close', 'Ctrl+Shift+W', () => closeTabs([tab])],
    ];
    const action = shortcuts.find(([id, standard]) => (keys[id] ?? standard) === combination)?.[2];
    if (action) { event.preventDefault(); event.stopPropagation(); action(); return; }
    if (!initial.hiddenSmoke && combination === topmostShortcut) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) toggleWindowTopmost();
      return;
    }
    const fontStep = event.key === '=' || event.key === '+' ? 1 : event.key === '-' ? -1 : event.key === '0' ? 'reset' : undefined;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && (!event.shiftKey || event.key === '+')
      && fontStep !== undefined && event.target instanceof HTMLElement && event.target.closest('.terminal-host')) {
      event.preventDefault();
      event.stopPropagation();
      adjustFont(fontStep);
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && /^Digit[1-6]$/.test(event.code)) {
      const profile = profiles[Number(event.code.at(-1)) - 1];
      if (profile) { event.preventDefault(); event.stopPropagation(); newTab(profileTarget(profile)); }
    }
    if (event.altKey && event.shiftKey && ['Equal', 'Minus'].includes(event.code)) {
      event.preventDefault(); event.stopPropagation(); setLayout(tab.panes.length === 1 ? (event.code === 'Equal' ? 2 : 3) : tab.panes.length === 2 ? 5 : 4);
    }
    if (event.key === 'Enter' && !palette && !menu && !(event.target as HTMLElement)?.closest('input, textarea, select, button, [contenteditable]')
      && activeState.status === 'closed' && activeState.target) {
      event.preventDefault();
      event.stopPropagation();
      launch(activePane, activeState.target);
      setRestore(false);
      return;
    }
    if (event.key === 'Escape') {
      if (document.querySelector('.terminal-context')) return;
      if (event.target instanceof Element && event.target.closest('.group-menu')) return;
      if (palette) setPalette(null);
      else if (menu) setMenu(null);
      else if (drawer === 'hosts' && groupForm) { event.preventDefault(); closeGroup(); }
      else if (log) setLog(null);
      else if (drawer && !pinned) setDrawer(null);
    }
  };
  useEffect(() => {
    const keys = (event: KeyboardEvent) => bindings.current(event);
    window.addEventListener('keydown', keys, true);
    return () => window.removeEventListener('keydown', keys, true);
  }, []);

  const drawerHead = (extra?: React.ReactNode) => <header className="sb-head"><div className="sb-seg">
    <button className={drawer === 'hosts' ? 'on' : ''} onClick={() => setDrawer('hosts')}>主机</button>
    <button className={drawer === 'files' ? 'on' : ''} onClick={() => setDrawer('files')}>文件</button>
  </div><div className="sb-head-acts">
    {extra}
    {drawer === 'hosts' && <IconButton icon="plus" label="新建主机" onClick={() => setModal({ type: 'save' })}/>}
    <IconButton icon="pin" label="固定抽屉" pressed={pinned} onClick={() => setPinned(!pinned)}/>
    <IconButton icon="close" label="收起抽屉" onClick={() => setDrawer(null)}/>
  </div></header>;
  const menuCommands = menu?.tab ? (() => {
    const item = menu.tab;
    return [
      { icon: 'edit', title: '重命名', run: () => beginRename(item) },
      { icon: 'copy', title: '复制会话', run: () => newTab(item.panes[item.active].snapshot().target) },
      { icon: 'columns', title: '向右拆分', run: () => {
        const pane = new Pane(bridge);
        if (item.panes.length >= 4) return;
        patch(item.id, relayout(item, [...item.panes, pane], pane));
        const target = item.panes[item.active].snapshot().target;
        if (target) launch(pane, target);
      } },
      { icon: 'close', title: '关闭其他', run: () => closeTabs(tabs.filter(value => value !== item)) },
      { icon: 'close', title: '关闭右侧', run: () => closeTabs(tabs.slice(tabs.indexOf(item) + 1)) },
      { icon: 'close', title: '关闭', run: () => closeTabs([item]) },
    ];
  })() : menu?.sidebar ? [
    { icon: 'folder', title: '新建分组', run: () => startGroup() },
    { icon: 'plus', title: '新建主机', run: () => setModal({ type: 'save' }) },
  ] : [
    ...(isWindows ? newLocalCommands : []), ...hostCommands.slice(0, 6), ...workspaceCommands,
    { icon: 'terminal', title: '命令面板', run: () => setPalette('all') }, ...settingsSections,
  ];
  const menuWidth = menu?.sidebar ? 242 : 296;
  const menuHeight = Math.min(menuCommands.length * 32 + 8, window.innerHeight - 46);
  const layoutName = { 1: 'single', 2: 'split-v', 3: 'split-h', 4: 'quad', 5: 'tri' }[tab.layout];

  return <div className={`workspace win ${statusVisible ? '' : 'status-hidden'}`} data-theme={resolvedTheme}
    onPointerDown={event => {
      const target = event.target as HTMLElement;
      if (drawer && !pinned && !target.closest('.sidebar, .sb-toggle, .fly, .pal, .file-sheet, .dialog')) setDrawer(null);
      if (menu && !target.closest('.fly, .nt-menu')) setMenu(null);
      if (palette === 'connect' && !target.closest('.pal, .nt-add')) setPalette(null);
    }} onDragEnd={finishDrag}>
    <header className={`titlebar ${drop === 'titlebar' ? 'tab-drop' : ''}`}
      onDragOver={event => {
        if (drag.current?.kind === 'pane' || drag.current?.kind === 'host') {
          event.preventDefault(); event.dataTransfer.dropEffect = drag.current.kind === 'host' ? 'copy' : 'move'; setDrop('titlebar');
        }
      }}
      onDragLeave={event => { if (dropTarget.current === 'titlebar' && !event.currentTarget.contains(event.relatedTarget as Node)) setDrop(null); }}
      onDrop={event => {
        event.preventDefault();
        const item = drag.current;
        if (item?.kind === 'host') newTab(profileTarget(item.profile));
        if (item?.kind === 'pane') {
          const source = tabs.find(value => value.panes.includes(item.pane));
          if (source) detach(item.pane, source);
        }
        finishDrag();
      }}>
      <button className={`sb-toggle ${drawer === 'hosts' ? 'on' : ''}`} aria-label="主机侧栏" title="主机侧栏 (Ctrl+B)" onClick={() => toggleDrawer('hosts')}><Icon name="sidebar"/></button>
      <button className={`sb-toggle sb-toggle-gap ${drawer === 'files' ? 'on' : ''}`} aria-label="文件传输侧栏" title="文件传输侧栏" onClick={() => toggleDrawer('files')}><Icon name="folder"/>{[...transferPanes].some(pane => tabs.some(item => item.panes.includes(pane))) && <span className="sb-tx-dot"/>}</button>
      <div className="tabs" role="tablist" aria-label="终端标签页">
        {tabs.map(item => <div className={`tab ${item.id === tab.id && modal?.type !== 'settings' ? 'active' : ''}`} key={item.id}
          draggable={rename !== item.id} onDragStart={event => beginDrag(event, { kind: 'tab', tab: item })}
          onAuxClick={event => { if (event.button === 1) { event.preventDefault(); closeTabs([item]); } }}
          onContextMenu={event => { event.preventDefault(); setMenu({ x: event.clientX, y: event.clientY, tab: item }); }}>
          <span className="tab-sep"/>
          {rename === item.id ? <input className="tab-rename" aria-label="标签页名称" autoFocus maxLength={100}
            onFocus={event => event.target.select()} value={renameValue} onChange={event => setRenameValue(event.target.value)}
            onBlur={() => endRename(item.id)}
            onKeyDown={event => { if (event.key === 'Enter') endRename(item.id); if (event.key === 'Escape') setRename(null); }}/>
          : <button className="tab-face" role="tab" aria-selected={item.id === tab.id && modal?.type !== 'settings'}
            aria-labelledby={`tab-title-${item.id}`} aria-describedby={`tab-status-${item.id}`}
            onClick={() => { setTabId(item.id); if (modal?.type === 'settings') setModal(null); }} onDoubleClick={() => beginRename(item)}>
            <TabFace tab={item} active={item.id === tab.id}/>
          </button>}
          <button className="tab-x" aria-label={`关闭 ${item.title}`} onClick={() => closeTabs([item])}><Icon name="close" size={13}/></button>
        </div>)}
        {modal?.type === 'settings' && <div className="tab active">
          <button type="button" className="tab-face" role="tab" aria-selected="true"><span className="tab-ico"><Icon name="settings" size={14}/></span><span className="tab-t">设置</span></button>
          <button className="tab-x" aria-label="关闭设置标签" onClick={() => setModal(null)}><Icon name="close" size={13}/></button>
        </div>}
      </div>
      <div className="newtab">
        <button className="nt-btn nt-add" aria-label="快捷连接" title="快捷连接 (Ctrl+Shift+T)" ref={addButton} onClick={() => palette === 'connect' ? setPalette(null) : quick()}><Icon name="plus"/></button>
        <button className="nt-btn nt-menu" aria-label="新建菜单" onClick={event => setMenu(menu ? null : { x: event.currentTarget.getBoundingClientRect().left - 4, y: 38 })}><Icon name="down" size={13}/></button>
      </div>
      <div className="drag" data-tauri-drag-region onMouseDown={event => {
        event.stopPropagation();
        if (event.button === 0) void bridge.windowAction(event.detail === 2 ? 'maximize' : 'drag').catch(reason => setMessage(String(reason)));
      }}/>
      <div className="caption">{!initial.hiddenSmoke && <button type="button" className="cap-btn window-topmost"
        aria-label="窗口置顶" aria-pressed={alwaysOnTop ?? undefined} aria-keyshortcuts={topmostShortcut?.replace('Ctrl+', 'Control+')}
        title={`窗口置顶${alwaysOnTop ? '（已开启）' : ''}${topmostShortcut ? ` · ${topmostShortcut}` : ''}`}
        disabled={topmostPending} onClick={toggleWindowTopmost}><Icon name="pin" size={14}/></button>}
      {(['minimize', 'maximize', 'close'] as const).map((action, index) => <button className={`cap-btn ${action}`} key={action}
        aria-label={['最小化窗口', '最大化或还原窗口', '关闭窗口'][index]} onClick={() => {
          const ready = action === 'close' ? flushSettings() : Promise.resolve();
          void ready.then(() => bridge.windowAction(action)).catch(reason => setMessage(String(reason)));
        }}>
        <Icon name={action} size={13}/>
      </button>)}</div>
      <div className="tab-drop-hint">松开以打开独立标签页</div>
    </header>
    <div className="content">
      {drawer === 'hosts' && <aside className={`sidebar ${pinned ? '' : 'overlay'}`} aria-label="主机抽屉">
        <SessionSidebar profiles={profiles} groupNames={groups} connect={profile => newTab(profileTarget(profile))}
          edit={value => { setFormError(''); setModal(value); }}
          openBackgroundMenu={(x, y) => setMenu({ x, y, sidebar: true })}
          drag={(event, profile) => beginDrag(event, { kind: 'host', profile })} header={drawerHead()}
          collapsed={collapsedGroups} setCollapsed={setCollapsedGroups}
          startGroup={startGroup} deleteGroup={name => {
            void editGroup({ action: 'delete', name }).catch(error => setMessage(String(error)));
          }}
          groupForm={groupForm && <form className="sb-form" key={groupForm.from ?? ''} onSubmit={event => { event.preventDefault(); saveGroup(); }}>
            <label className="sb-form-title" htmlFor="session-group-name">组名</label>
            <input id="session-group-name" autoFocus maxLength={100} value={groupForm.name} readOnly={profileBusy}
              onFocus={event => event.target.select()}
              onChange={event => setGroupForm({ ...groupForm, name: event.target.value, error: undefined })}/>
            {groupForm.error && <div className="error" role="alert">{groupForm.error}</div>}
            <div className="sb-form-row">
              <button className="btn sm" type="button" disabled={profileBusy} onClick={closeGroup}>取消</button>
              <button className="btn sm primary" type="submit" disabled={profileBusy}>{groupForm.from ? '保存组名' : '创建分组'}</button>
            </div>
          </form>}
          dropGroup={drop && typeof drop === 'object' && 'group' in drop ? drop.group : undefined}
          dragOverGroup={groupDragOver} onDropGroup={groupDrop} dragLeaveGroup={(event, group) => {
            const current = dropTarget.current;
            if (current && typeof current === 'object' && 'group' in current && current.group === group
              && !event.currentTarget.contains(event.relatedTarget as Node)) setDrop(null);
          }}
          local={<div className="local-strip" role="group" aria-label="本地终端">{localCommands.map(item => <button type="button" key={item.title}
            className="local-pill" onClick={item.run}><Icon name={item.icon} size={14}/>{item.title}</button>)}</div>}>
          <section><button className="sb-group" aria-expanded={!workspacesCollapsed} onClick={() => setWorkspacesCollapsed(!workspacesCollapsed)}>
            <Icon name={workspacesCollapsed ? 'chevron' : 'down'} size={12}/><span>工作区</span><span className="cnt">{saved.length}</span>
          </button>{!workspacesCollapsed && saved.map(item => <div className="workspace-entry" key={item.id} onContextMenu={event => {
            event.preventDefault(); setWorkspaceEdit(item.id); setWorkspaceName(item.title);
          }}>
            <button className="sb-host workspace-host" aria-label={item.title} onClick={() => openWorkspace(item)}>
              <Icon name={item.layout === 4 ? 'four' : item.layout === 3 ? 'rows' : 'columns'} size={15}/>
              <span className="sb-host-info"><span className="sb-host-name">{item.title}</span>
                <span className="sb-host-sub">{paneCount(item.layout)} 个窗格 · {item.layout === 4 ? '2 × 2 网格' : item.layout === 3 ? '上下分屏' : '终端布局'}</span></span>
            </button>
            <span className="workspace-actions"><IconButton icon="edit" label={`重命名 ${item.title}`} onClick={() => { setWorkspaceEdit(item.id); setWorkspaceName(item.title); }}/>
            <IconButton icon="trash" label={`删除 ${item.title}`} onClick={() => setSaved(values => values.filter(value => value !== item))}/></span>
          </div>)}</section>
          {workspaceName !== null ? <form className="sb-form" onSubmit={event => { event.preventDefault(); saveWorkspace(); }}>
            <input aria-label="工作区名称" placeholder="工作区名称" autoFocus value={workspaceName} onChange={event => setWorkspaceName(event.target.value)}/>
            <div className="sb-form-row"><button className="btn sm" type="button" onClick={() => { setWorkspaceName(null); setWorkspaceEdit(undefined); }}>取消</button>
              <button className="btn sm primary" type="submit">保存</button></div>
          </form> : tab.panes.length > 1 && <button className="sb-save-ws" onClick={() => setWorkspaceName(tab.title)}><Icon name="plus" size={13}/> 将当前分屏保存为工作区</button>}
        </SessionSidebar>
      </aside>}
      {tabs.flatMap(item => item.panes.map(pane => <FileDrawer key={pane.id} pane={pane} header={drawerHead} pinned={pinned}
        downloadDirectory={downloadDirectory} choosingDirectory={choosingDirectory}
        chooseDirectory={initial.directoryPickerAvailable ? chooseDownloadDirectory : undefined}
        resetDirectory={() => setDownloadDirectory(null)}
        open={drawer === 'files' && pane === activePane} location={sftpLocation?.pane === pane ? sftpLocation : undefined} dropped={droppedFiles?.pane === pane ? droppedFiles : undefined}
        transferActive={(item, active) => setTransferPanes(values => {
          if (active === values.has(item)) return values;
          const next = new Set(values); if (active) next.add(item); else next.delete(item); return next;
        })}/>))}
      <main className="stage">
        <div className={`panes L-${layoutName} ${tab.panes.length > 1 ? dim ? 'multi dim' : 'multi' : ''} ${tab.zoom ? 'zoomed' : ''} ${tab.broadcast ? 'bc' : ''}`}
          style={{ '--split-x': `${tab.horizontal}%`, '--split-y': `${tab.vertical}%`, '--sx': `${tab.horizontal}%`, '--sy': `${tab.vertical}%` } as CSSProperties}>
          <Suspense fallback={null}>
            {tabs.flatMap(item => item.panes.map((pane, index) => <TerminalPane key={pane.id} pane={pane} index={index}
              visible={item.id === tab.id && (!item.zoom || index === item.active)} active={item.id === tab.id && index === item.active}
              inputBlocked={Boolean(modal || palette || log)}
              fontSize={settings.fontSize} adjustFont={adjustFont} theme={resolvedTheme} bridge={bridge}
              multi={item.panes.length > 1} zoomed={Boolean(item.zoom)} broadcast={item.broadcast}
              zoom={zoom} close={() => removePane(pane)} dragStart={event => beginDrag(event, { kind: 'pane', pane })}
              dropLabel={drop && typeof drop === 'object' && 'pane' in drop && drop.pane === pane.id
                ? drag.current?.kind === 'pane' ? '互换窗格位置' : !drag.current ? '松开以上传文件' : undefined : undefined}
              dropZone={drop && typeof drop === 'object' && 'pane' in drop && drop.pane === pane.id ? drop.zone : undefined}
              dragOver={event => {
                const item = drag.current;
                if (pane.fileSession() && event.dataTransfer.types.includes('Files')) { event.preventDefault(); setDrop({ pane: pane.id, zone: 'center' }); return; }
                if (!item || item.kind === 'pane' && item.pane === pane || item.kind === 'tab' && item.tab.id === tab.id) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = item.kind === 'host' ? 'copy' : 'move';
                const rect = event.currentTarget.getBoundingClientRect();
                const x = (event.clientX - rect.left) / rect.width;
                const y = (event.clientY - rect.top) / rect.height;
                const zone = item.kind === 'pane' ? 'center' : x < .28 ? 'left' : x > .72 ? 'right' : y < .28 ? 'top' : y > .72 ? 'bottom' : 'center';
                setDrop({ pane: pane.id, zone });
              }}
              dragLeave={event => {
                const current = dropTarget.current;
                if (current && typeof current === 'object' && 'pane' in current && current.pane === pane.id
                  && !event.currentTarget.contains(event.relatedTarget as Node)) setDrop(null);
              }}
              onDrop={event => {
                if (pane.fileSession() && event.dataTransfer.files.length) {
                  event.preventDefault(); setDroppedFiles({ pane, files: Array.from(event.dataTransfer.files), id: newId() }); finishDrag();
                  patch(item.id, { active: index }); setDrawer('files'); return;
                }
                const preview = dropTarget.current;
                if (drag.current && preview && typeof preview === 'object' && 'pane' in preview && preview.pane === pane.id) {
                  event.preventDefault(); dropOnPane(pane, preview.zone, drag.current); finishDrag();
                }
              }}
              select={() => patch(item.id, { active: index })}
              notify={setMessage}
              direct={() => direct(pane)} quick={quick} addHighlight={createRule} openLog={() => showLog(pane)}
              locatePath={path => {
                if (!pane.fileSession()) return;
                setSftpLocation({ path, pane, id: newId() }); setDrawer('files');
              }}
              send={(data, user, binary) => {
                pane.write(data, binary);
                if (user && item.broadcast && item.id === tab.id && item.panes[item.active] === pane) {
                  for (const other of item.panes) if (other !== pane) other.write(data, binary);
                }
              }}
              reconnect={() => {
                const { target, status } = pane.snapshot();
                if (target) launch(pane, status === 'error' ? { ...target, secret: undefined, skipStored: true } : target);
              }}/>))}
          </Suspense>
          {!tab.zoom && [2, 4, 5].includes(tab.layout) && <Divider axis="horizontal" value={tab.horizontal} change={horizontal => patch(tab.id, { horizontal })}/>}
          {!tab.zoom && [3, 4, 5].includes(tab.layout) && <Divider axis="vertical" value={tab.vertical} change={vertical => patch(tab.id, { vertical })}/>}
        </div>
      </main>
    </div>
    <footer className="status" hidden={!statusVisible}><div className="sg"><span className="si"><PaneFooter pane={activePane}/></span>
      {activeState.target && !activeState.target.local && <span className="si mono">{activeState.target.connection.username}@{activeState.target.connection.host}:{activeState.target.connection.port}</span>}
      {activeState.status === 'connected' && activeState.rtt !== undefined && <span className="si mono">{activeState.rtt} ms</span>}
      {activeState.cwd && <span className="si mono">{activeState.cwd}</span>}
    </div><div className="sg">
      {tab.panes.length > 1 && <button className={`si ${tab.zoom ? 'on' : ''}`} onClick={zoom}><Icon name="maximize" size={12}/>{tab.zoom ? '已放大' : '放大'}</button>}
      {tab.panes.length > 1 && <button className={`si ${tab.broadcast ? 'bc' : ''}`} aria-pressed={tab.broadcast} onClick={() => patch(tab.id, { broadcast: !tab.broadcast })}>
        <Icon name="broadcast" size={13}/>{tab.broadcast ? `广播到 ${tab.panes.length} 个窗格` : '广播'}</button>}
      {activeState.alerts && (activeState.alerts.errors > 0 || activeState.alerts.warnings > 0) && <button
        className={`si ${activeState.filter ? 'on' : ''}`} title={activeState.filter ? '显示全部输出' : '只看告警'}
        aria-label="切换状态栏告警筛选" aria-pressed={Boolean(activeState.filter)} onClick={() => activePane.setFilter(!activeState.filter)}>
        {activeState.alerts.errors > 0 && <span className="c-e">{activeState.alerts.errors} 错误</span>}
        {activeState.alerts.warnings > 0 && <span className="c-w">{activeState.alerts.warnings} 警告</span>}
      </button>}
      {transferPanes.size > 0 && <button className="si on" onClick={() => setDrawer('files')}><Icon name="folder" size={12}/>传输中</button>}
      <button className={`si ${activeState.highlight && settings.highlight ? 'on' : ''}`} onClick={() => activePane.toggleHighlight()}
        onContextMenu={event => { event.preventDefault(); openSettings('highlight'); }}>高亮{activeState.highlight && settings.highlight ? '' : ' 已关'}</button>
      <button className="si" onClick={() => log ? setLog(null) : showLog(activePane)}>{settings.logs.enabled ? '记录中' : '未记录'}</button>
      {activeState.size && <span className="si mono">{activeState.size.cols}×{activeState.size.rows}</span>}
      <Updates bridge={bridge} initial={initial.update} request={updateRequest} statusVisible={statusVisible}/>
    </div></footer>
    {restore && <div className="restore-bar" role="status">
      <span>已恢复上次工作区</span><button className="btn sm primary" onClick={() => {
        for (const item of tabs) for (const pane of item.panes) {
          const { status, target } = pane.snapshot();
          if (status === 'closed' && target) launch(pane, target);
        }
        setRestore(false);
      }}>重新连接全部</button><IconButton icon="close" label="关闭恢复提示" onClick={() => setRestore(false)}/>
    </div>}
    {log && <div className="log-sheet" role="dialog" aria-label="会话日志预览">
      <div className="log-sheet-hd"><span>会话记录 <span className="mono">· {log.title}</span></span>
        <IconButton icon="close" label="关闭日志预览" onClick={() => setLog(null)}/></div>
      <div className="log-view-tabs">
        <button className="btn sm" aria-pressed={log.view === 'archive'} disabled={!log.archive?.files}
          onClick={() => setLog({ ...log, view: 'archive' })}>会话档案</button>
        <button className="btn sm" aria-pressed={log.view === 'buffer'} onClick={() => setLog({ ...log, view: 'buffer' })}>当前终端缓冲区</button>
      </div>
      <pre className="log-sheet-pre">{log.loading ? '正在读取日志档案…' : (log.view === 'archive' ? log.archive?.text : log.text) || '当前没有输出'}</pre>
      <div className="log-sheet-ft"><span role="status">{log.error || (log.view === 'archive' && log.archive
        ? `${log.archive.files} 个分卷 · ${log.archive.truncated ? '预览末尾 32 KiB' : '完整预览'}` : '仅当前 xterm 缓冲区')}</span><div className="button-row">
        <button className="btn sm" disabled={!(log.view === 'archive' ? log.archive?.text : log.text)}
          onClick={() => void bridge.writeClipboard(log.view === 'archive' ? log.archive?.text ?? '' : log.text).catch(reason => setMessage(String(reason)))}>复制</button>
        {log.view === 'archive' ? <button className="btn sm primary" disabled={!log.id || !log.archive?.files}
          onClick={() => { if (log.id) void bridge.archiveExport(log.id, log.title)
            .then(path => setMessage(`已导出到 ${path}`)).catch(reason => setMessage(String(reason))); }}>导出完整 .log</button>
          : <button className="btn sm" disabled={!log.text}
            onClick={() => saveDownload(`${log.title.replace(/[^\p{L}\p{N}_-]/gu, '_')}-buffer.log`, log.text, 'text/plain;charset=utf-8')}>导出缓冲区 .log</button>}
      </div></div>
    </div>}
    {menu && <div className="fly" role={menu.sidebar ? 'menu' : undefined} aria-label={menu.sidebar ? '主机侧栏背景' : undefined}
      style={{ left: Math.max(8, Math.min(menu.x, window.innerWidth - menuWidth - 8)), top: Math.min(menu.y, window.innerHeight - menuHeight - 8), width: menuWidth, maxHeight: menuHeight }}
      onContextMenu={menu.sidebar ? event => event.preventDefault() : undefined}
      onKeyDown={menu.sidebar ? event => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        Array.from(event.currentTarget.querySelectorAll('button')).find(button => button !== document.activeElement)?.focus();
      } : undefined}>
      {menuCommands.map((item, i) => <button className="mi" key={item.title} role={menu.sidebar ? 'menuitem' : undefined}
        autoFocus={menu.sidebar && i === 0} onClick={() => { setMenu(null); item.run(); }}>
        <span className="ico"><Icon name={item.icon}/></span><span className="lbl">{item.title}</span>
        {!menu.tab && item.icon === 'server' && <kbd>Ctrl+Shift+{hostCommands.indexOf(item) + 1}</kbd>}
      </button>)}
    </div>}
    {palette && <Palette key={palette} mode={palette} left={Math.min(addButton.current?.offsetLeft ?? 8, window.innerWidth - 340)}
      commands={palette === 'connect' ? commandList.filter(item => item.icon === 'server' || item.icon === 'bolt' || newLocalCommands.includes(item)) : commandList}
      close={() => setPalette(null)} direct={newTab}/>}
    {modal?.type === 'settings' && <SettingsForm settings={settings} bridge={bridge} close={() => setModal(null)} saveSettings={saveSettings}
      initialSection={modal.section} dim={dim} changeDim={setDim} restoreEnabled={restoreEnabled} changeRestore={setRestoreEnabled} showUpdate={showUpdate} theme={theme} changeTheme={setTheme} statusVisible={statusVisible} changeStatus={setStatusVisible}
      profiles={profiles} editProfile={profile => setModal({ type: profile ? 'edit' : 'save', profile })}
      snippets={snippets} changeSnippets={setSnippets} bindings={keys} changeBindings={setKeys} update={initial.update}/>}
    {modal && (modal.type === 'direct' || modal.type === 'save' || modal.type === 'edit' || modal.type === 'duplicate') &&
      <ConnectionForm key={modal.type === 'direct' ? `direct-${modal.pane.id}` : `${modal.type}-${modal.profile?.id ?? ''}`}
        mode={modal.type} original={modal.type === 'direct' ? undefined : modal.profile}
        initialGroup={modal.type === 'direct' ? undefined : modal.group}
        persistent={initial.persistentSecrets} profiles={profiles} groups={groups}
        close={() => { if (!profileWrite.current) setModal(null); }}
        submit={async (connection, group, edit) => {
          if (modal.type === 'direct') {
            launch(modal.pane, { connection: { ...connection, name: connection.name.trim() || connection.host }, secret: edit.action === 'replace' ? edit.value : undefined });
          } else {
            const profile = { ...connection, id: modal.type === 'edit' && modal.profile ? modal.profile.id : newId(), group, hasSecret: false };
            await writeProfiles(async () => {
              setCatalog(await bridge.saveProfile(profile, edit, modal.type === 'duplicate' ? modal.profile?.id : undefined));
            });
          }
          setModal(null);
        }}/>}
    {modal?.type === 'delete' && <Dialog title="删除会话" close={() => { if (!profileWrite.current) setModal(null); }}><div className="dialog-body">
      <p>删除「{modal.profile.name}」及其保存的凭据？</p>
      {formError && <p className="error" role="alert">{formError}</p>}
      <div className="button-row"><button disabled={profileBusy} onClick={() => setModal(null)}>取消</button><button className="danger" disabled={profileBusy} onClick={() => {
        void writeProfiles(async () => {
          setCatalog(await bridge.deleteProfile(modal.profile.id));
          setModal(null);
        }).catch(error => setFormError(String(error)));
      }}>删除会话</button></div>
    </div></Dialog>}
    {!initial.hiddenSmoke && navigator.userAgent.includes('Windows') && <DeliveryAuthorization tabs={tabs}/>}
    {message && <div className="toast show" role="status">{message}</div>}
  </div>;
}

export function App() {
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { void bridge.initialize().then(setBootstrap).catch(reason => setError(String(reason))); }, []);
  if (bootstrap) return <Workspace initial={bootstrap}/>;
  return <main className="bootstrap"><span className="brand-icon"><Icon name="terminal" size={23}/></span><h1>Terminal</h1>{error ? <p className="error" role="alert">{error}</p> : <p>正在加载…</p>}</main>;
}
