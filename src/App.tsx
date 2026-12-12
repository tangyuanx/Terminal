import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import { bridge } from './bridge';
import { ConnectionForm, CredentialForm, Dialog, QuickConnect, SettingsForm } from './Forms';
import { Icon, IconButton } from './icons';
import { fuzzy, makeTab, paneCount, newId } from './panes';
import type { Layout, Pane, Tab } from './panes';
import type { Bootstrap, Profile, Target } from './types';
import { Updates } from './Updates';

const TerminalPane = lazy(() => import('./TerminalPane').then(module => ({ default: module.TerminalPane })));

type Modal = { type: 'direct'; pane: Pane; tab: string } | { type: 'quick'; pane: Pane; tab: string }
  | { type: 'save' | 'edit' | 'duplicate'; profile?: Profile }
  | { type: 'credential'; pane: Pane; tab: string; target: Target }
  | { type: 'delete'; profile: Profile }
  | { type: 'settings' };

const layouts: { id: Layout; icon: string; label: string }[] = [
  { id: 1, icon: 'one', label: '单窗格' }, { id: 2, icon: 'columns', label: '左右分屏' },
  { id: 3, icon: 'rows', label: '上下分屏' }, { id: 4, icon: 'four', label: '四分屏' },
];

function PaneFooter({ pane }: { pane: Pane }) {
  const state = useSyncExternalStore(pane.subscribe, pane.snapshot);
  return <span className="footer-connection"><span className={`connection-dot ${state.status}`}/>{
    state.status === 'connected' ? 'SSH 已连接' : state.status === 'connecting' ? '正在连接' : state.status === 'empty' ? '本地工作区' : 'SSH 已断开'
  }</span>;
}

function Divider({ axis, value, change }: { axis: 'horizontal' | 'vertical'; value: number; change: (percent: number) => void }) {
  const coordinate = (event: ReactPointerEvent<HTMLDivElement>) => {
    const bounds = event.currentTarget.parentElement?.getBoundingClientRect();
    if (!bounds) return;
    const number = axis === 'horizontal' ? (event.clientX - bounds.left) / bounds.width : (event.clientY - bounds.top) / bounds.height;
    change(Math.max(20, Math.min(80, number * 100)));
  };
  return <div role="separator" aria-label={axis === 'horizontal' ? '左右分屏分割线' : '上下分屏分割线'} aria-orientation={axis === 'horizontal' ? 'vertical' : 'horizontal'}
    aria-valuemin={20} aria-valuemax={80} aria-valuenow={Math.round(value)} tabIndex={0} className={`divider ${axis}`}
    onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); coordinate(event); }}
    onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) coordinate(event); }}
    onKeyDown={event => {
      const negative = axis === 'horizontal' ? 'ArrowLeft' : 'ArrowUp';
      const positive = axis === 'horizontal' ? 'ArrowRight' : 'ArrowDown';
      if (event.key === negative || event.key === positive) {
        event.preventDefault();
        change(Math.max(20, Math.min(80, value + (event.key === negative ? -3 : 3))));
      }
    }}/>;
}

function SessionSidebar({ profiles, connect, edit, add, quick }: {
  profiles: Profile[];
  connect: (profile: Profile) => void;
  edit: (modal: Modal) => void;
  add: () => void;
  quick: () => void;
}) {
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const groups = new Map<string, Profile[]>();
  for (const profile of profiles) {
    if (!fuzzy(`${profile.name} ${profile.group} ${profile.username}@${profile.host}:${profile.port}`, query)) continue;
    const group = profile.group || '未分组';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)?.push(profile);
  }
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    document.addEventListener('click', close);
    return () => document.removeEventListener('click', close);
  }, [menu]);
  return <aside className="sidebar" aria-label="会话管理栏">
    <header className="sidebar-header"><h2>会话</h2><IconButton icon="plus" label="新建会话" onClick={add}/></header>
    <div className="sidebar-filter"><label className="search-field"><Icon name="search"/><input aria-label="筛选会话" placeholder="筛选会话" value={query} onChange={event => setQuery(event.target.value)}/>{query && <IconButton icon="close" label="清空筛选" onClick={() => setQuery('')}/>}</label></div>
    <div className="sidebar-list">
      {[...groups].map(([group, entries]) => <section key={group}>
        <button className="group-label" aria-expanded={!collapsed.has(group) || Boolean(query)} onClick={() => {
          setCollapsed(previous => { const next = new Set(previous); if (next.has(group)) next.delete(group); else next.add(group); return next; });
        }}>
          <Icon name={collapsed.has(group) && !query ? 'chevron' : 'down'} size={13}/><Icon name="folder" size={14}/>
          <span>{group}</span><small>{entries.length}</small>
        </button>
        {(!collapsed.has(group) || query) && entries.map(profile => <div key={profile.id} className={`profile-wrap ${selected === profile.id ? 'selected' : ''}`}>
          <button className="profile-row" title={`双击连接 ${profile.name}`}
            onClick={() => setSelected(profile.id)} onDoubleClick={() => connect(profile)}
            onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); connect(profile); } }}
            onContextMenu={event => { event.preventDefault(); setMenu(profile.id); }}>
            <span className="profile-icon"><Icon name="server" size={15}/></span><span className="profile-text"><strong>{profile.name}</strong><small>{profile.username}@{profile.host}</small></span>
          </button>
          <button className="icon-button profile-more" aria-label={`管理 ${profile.name}`} aria-expanded={menu === profile.id}
            onClick={event => { event.stopPropagation(); setMenu(value => value === profile.id ? null : profile.id); }}><Icon name="more"/></button>
          {menu === profile.id && <div className="profile-menu">
            <button onClick={() => connect(profile)}><Icon name="bolt"/> 连接</button>
            <button onClick={() => edit({ type: 'edit', profile })}><Icon name="edit"/> 编辑</button>
            <button onClick={() => edit({ type: 'duplicate', profile })}><Icon name="copy"/> 复制</button>
            <button className="error" onClick={() => edit({ type: 'delete', profile })}><Icon name="trash"/> 删除</button>
          </div>}
        </div>)}
      </section>)}
      {!groups.size && <p className="sidebar-empty">{profiles.length ? '没有匹配的会话' : '还没有保存的会话'}</p>}
    </div>
    <button className="sidebar-quick" onClick={quick}><Icon name="search"/> 快捷连接 <kbd>Ctrl K</kbd></button>
  </aside>;
}

export function Workspace({ initial }: { initial: Bootstrap }) {
  const [profiles, setProfiles] = useState(initial.profiles);
  const [settings, setSettings] = useState(initial.settings);
  const [tabs, setTabs] = useState(() => [makeTab(bridge, '工作区 1')]);
  const [tabId, setTabId] = useState(tabs[0].id);
  const [sidebar, setSidebar] = useState(true);
  const [modal, setModal] = useState<Modal | null>(null);
  const [formError, setFormError] = useState('');
  const serial = useRef(1);
  const focusSource = useRef(new Map<string, Pane>());
  const tab = tabs.find(item => item.id === tabId) ?? tabs[0];
  const activePane = tab.panes[tab.active];
  const actions = useRef({ tab, modal });
  actions.current = { tab, modal };

  useEffect(() => { void bridge.ready().catch(() => undefined); }, []);

  const patch = (id: string, fields: Partial<Tab>) => setTabs(values => values.map(value => value.id === id
    && Object.entries(fields).some(([key, next]) => value[key as keyof Tab] !== next) ? { ...value, ...fields } : value));
  const setLayout = (id: string, layout: Layout) => setTabs(values => values.map(value => value.id === id
    ? { ...value, layout, active: Math.min(value.active, paneCount(layout) - 1) } : value));
  const quick = (pane = activePane, id = tab.id) => setModal({ type: 'quick', pane, tab: id });
  const direct = (pane = activePane, id = tab.id) => setModal({ type: 'direct', pane, tab: id });

  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || actions.current.modal) return;
      const { tab } = actions.current;
      if (event.shiftKey && /^Digit[1-4]$/.test(event.code)) {
        event.preventDefault();
        event.stopPropagation();
        setLayout(tab.id, Number(event.code.at(-1)) as Layout);
      } else if (event.code === 'KeyK') {
        event.preventDefault();
        event.stopPropagation();
        setModal({ type: 'quick', pane: tab.panes[tab.active], tab: tab.id });
      }
    };
    window.addEventListener('keydown', handle, true);
    return () => window.removeEventListener('keydown', handle, true);
  }, []);

  const newTab = () => {
    const added = makeTab(bridge, `工作区 ${++serial.current}`);
    setTabs(values => [...values, added]);
    setTabId(added.id);
  };
  const closeTab = (closing: Tab) => {
    closing.panes.forEach(pane => pane.clear());
    focusSource.current.delete(closing.id);
    const index = tabs.indexOf(closing);
    const rest = tabs.filter(item => item !== closing);
    if (rest.length === 0) rest.push(makeTab(bridge, `工作区 ${++serial.current}`));
    setTabs(rest);
    if (tab.id === closing.id) setTabId(rest[Math.min(index, rest.length - 1)]?.id ?? rest[0].id);
  };
  const start = (pane: Pane, id: string, target: Target) => {
    focusSource.current.set(id, pane);
    pane.start(target);
    setModal(null);
  };
  const connect = (profile: Profile, pane = activePane, id = tab.id) => {
    const target: Target = { savedId: profile.id, connection: profile };
    if (!profile.hasSecret) setModal({ type: 'credential', pane, tab: id, target });
    else start(pane, id, target);
  };
  const reconnect = (pane: Pane, id: string) => {
    const { target, status } = pane.snapshot();
    if (!target) return;
    if (status === 'error') setModal({ type: 'credential', pane, tab: id, target });
    else start(pane, id, target);
  };
  const send = (source: Tab, pane: Pane, text: string, user: boolean, binary?: boolean) => {
    pane.write(text, binary);
    if (!user || !source.broadcast || source.id !== tab.id || tab.panes[tab.active] !== pane) return;
    for (const other of source.panes.slice(0, paneCount(source.layout))) if (other !== pane) other.write(text);
  };

  return <div className="workspace">
    <header className="app-header">
      <div className="brand"><span className="brand-icon"><Icon name="terminal" size={19}/></span><h1>Terminal</h1></div>
      <div className="app-actions">
        <button className="quiet" onClick={() => direct()}><Icon name="bolt"/> 临时直连</button>
        <IconButton icon="settings" label="打开设置" onClick={() => setModal({ type: 'settings' })}/>
      </div>
    </header>
    <div className="body">
      {sidebar && <SessionSidebar profiles={profiles} connect={profile => connect(profile)} edit={value => { setFormError(''); setModal(value); }} add={() => setModal({ type: 'save' })} quick={() => quick()}/>}
      <main className="workbench">
        <div className="tabbar">
          <IconButton icon="sidebar" label={sidebar ? '折叠会话管理栏' : '展开会话管理栏'} pressed={sidebar} onClick={() => setSidebar(value => !value)}/>
          <div className="tabs" role="tablist" aria-label="终端标签页">
            {tabs.map(item => <div className={`tab-wrap ${item.id === tab.id ? 'selected' : ''}`} key={item.id}>
              <button role="tab" aria-selected={item.id === tab.id} onClick={() => setTabId(item.id)}><Icon name="terminal" size={14}/><span>{item.title}</span></button>
              <IconButton icon="close" label={`关闭 ${item.title}`} onClick={() => closeTab(item)}/>
            </div>)}
          </div>
          <IconButton icon="plus" label="新建标签页" onClick={newTab}/>
        </div>
        <div className="toolbar">
          <div className="toolbar-left"><span>终端</span><span className="toolbar-divider"/><div className="layout-buttons" aria-label="分屏布局">
            {layouts.map(layout => <IconButton key={layout.id} icon={layout.icon} label={layout.label} pressed={tab.layout === layout.id} onClick={() => setLayout(tab.id, layout.id)}/>)}
          </div></div>
          <button className={`broadcast ${tab.broadcast ? 'enabled' : ''}`} aria-pressed={tab.broadcast} onClick={() => patch(tab.id, { broadcast: !tab.broadcast })}><Icon name="broadcast"/>广播{tab.broadcast ? '开启' : '关闭'}</button>
        </div>
        {tab.broadcast && <div className="broadcast-alert" role="status"><Icon name="alert"/> 当前标签页正在广播。输入会发送到所有可见且已连接的窗格。</div>}
        <div className="work-area"><Suspense fallback={null}>
          {tabs.map(item => {
            const horizontal = item.layout === 2 || item.layout === 4;
            const vertical = item.layout === 3 || item.layout === 4;
            const source = focusSource.current.get(item.id) ?? item.panes[item.active];
            return <div className={`terminal-grid layout-${item.layout}`} key={item.id} hidden={item.id !== tab.id}
              style={{ '--split-x': `${item.horizontal}%`, '--split-y': `${item.vertical}%` } as CSSProperties}>
              {item.panes.map((pane, index) => <TerminalPane key={pane.id} pane={pane} index={index}
                visible={item.id === tab.id && index < paneCount(item.layout)} active={item.id === tab.id && index === item.active}
                fontSize={settings.fontSize} bridge={bridge}
                clone={pane === source ? undefined : source.snapshot().target ?? item.panes.find(other => other !== pane && other.snapshot().target)?.snapshot().target}
                select={() => {
                  if (pane.snapshot().target) focusSource.current.set(item.id, pane);
                  patch(item.id, { active: index });
                }}
                direct={() => direct(pane, item.id)} quick={() => quick(pane, item.id)}
                send={(text, user, binary) => send(item, pane, text, user, binary)} reconnect={() => reconnect(pane, item.id)}/>)}
              {horizontal && <Divider axis="horizontal" value={item.horizontal} change={value => patch(item.id, { horizontal: value })}/>}
              {vertical && <Divider axis="vertical" value={item.vertical} change={value => patch(item.id, { vertical: value })}/>}
            </div>;
          })}
        </Suspense></div>
      </main>
    </div>
    <footer className="statusbar"><div className="status-left"><PaneFooter pane={activePane}/><span className="toolbar-divider"/><span>UTF-8</span><span className="toolbar-divider"/><span>{paneCount(tab.layout)} 个窗格</span></div>
      <div className="status-right"><span title="会话日志设置在连接建立时生效" className="log-status"><Icon name="folder" size={14}/> 日志{settings.logs.enabled ? '开启' : '关闭'}</span><Updates bridge={bridge} initial={initial.update}/></div>
    </footer>
    {modal?.type === 'settings' && <SettingsForm settings={settings} bridge={bridge} close={() => setModal(null)} saved={next => { setSettings(next); setModal(null); }}/>}
    {modal?.type === 'quick' && <QuickConnect profiles={profiles} close={() => setModal(null)} select={profile => connect(profile, modal.pane, modal.tab)} direct={() => direct(modal.pane, modal.tab)}/>}
    {modal?.type === 'credential' && <CredentialForm profile={modal.target.connection} close={() => setModal(null)} submit={secret => start(modal.pane, modal.tab, { ...modal.target, secret })}/>}
    {modal && (
      modal.type === 'direct' || modal.type === 'save' || modal.type === 'edit' || modal.type === 'duplicate'
    ) && <ConnectionForm key={modal.type === 'direct' ? `direct-${modal.pane.id}` : `${modal.type}-${modal.profile?.id ?? ''}`}
      mode={modal.type} original={modal.type === 'direct' ? undefined : modal.profile}
      persistent={initial.persistentSecrets} close={() => setModal(null)}
      submit={async (connection, group, edit) => {
        if (modal.type === 'direct') {
          start(modal.pane, modal.tab, { connection: { ...connection, name: connection.name.trim() || connection.host }, secret: edit.action === 'replace' ? edit.value : undefined });
        } else {
          const profile = { ...connection, id: modal.type === 'edit' && modal.profile ? modal.profile.id : newId(), group, hasSecret: false };
          setProfiles(await bridge.saveProfile(profile, edit, modal.type === 'duplicate' ? modal.profile?.id : undefined));
          setModal(null);
        }
      }}/>}
    {modal?.type === 'delete' && <Dialog title="删除会话" close={() => setModal(null)}><div className="dialog-body">
      <p>删除「{modal.profile.name}」及其保存的凭据？</p>
      {formError && <p className="error" role="alert">{formError}</p>}
      <div className="button-row"><button onClick={() => setModal(null)}>取消</button><button className="danger" onClick={() => {
        void bridge.deleteProfile(modal.profile.id).then(next => { setProfiles(next); setModal(null); }).catch(error => setFormError(String(error)));
      }}>删除会话</button></div>
    </div></Dialog>}
  </div>;
}

export function App() {
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { void bridge.initialize().then(setBootstrap).catch(reason => setError(String(reason))); }, []);
  if (bootstrap) return <Workspace initial={bootstrap}/>;
  return <main className="bootstrap"><span className="brand-icon"><Icon name="terminal" size={23}/></span><h1>Terminal</h1>{error ? <p className="error" role="alert">{error}</p> : <p>正在加载…</p>}</main>;
}
