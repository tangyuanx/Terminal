import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode, RefObject } from 'react';
import type { Bridge, HighlightSpan } from './bridge';
import { Icon, IconButton } from './icons';
import { newId } from './panes';
import { localShellOptions, maxFontSize, minFontSize } from './terminalSettings';
import type { Connection, LocalShell, Profile, Rule, SecretEdit, Settings, UpdateSnapshot } from './types';

export function Dialog({ title, close, children, wide = false, initialFocus }: {
  title: string; close: () => void; children: ReactNode; wide?: boolean; initialFocus?: RefObject<HTMLElement | null>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    initialFocus?.current?.focus();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);
  return <dialog ref={ref} className={wide ? 'dialog wide' : 'dialog'} aria-label={title}
    onCancel={event => { event.preventDefault(); close(); }}
    onClick={event => { if (event.target === event.currentTarget) { const rect = event.currentTarget.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close(); } }}>
    <div className="dialog-header"><h2>{title}</h2><IconButton icon="close" label="关闭弹窗" onClick={close}/></div>
    {children}
  </dialog>;
}

const blank: Connection = { name: '', host: '', port: 22, username: '', auth: 'password', keyPath: '' };

function GroupField({ group, change, groups }: {
  group: string; change: (value: string) => void; groups: string[];
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [filtering, setFiltering] = useState(false);
  const [active, setActive] = useState(-1);
  const names = groups.filter(Boolean);
  const options = filtering ? names.filter(name => name.toLowerCase().includes(group.trim().toLowerCase())) : names;
  const expanded = open && options.length > 0;
  const close = () => { setOpen(false); setActive(-1); setFiltering(false); };
  const choose = (name: string) => { change(name); close(); };
  const optionId = (index: number) => `${id}-option-${index}`;
  useEffect(() => {
    if (expanded && active >= 0) document.getElementById(optionId(active))?.scrollIntoView({ block: 'nearest' });
  }, [active, expanded, id]);

  return <div className="group-field" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) close();
  }}>
    <label htmlFor={id}>分组
      <input ref={input} id={id} role="combobox" aria-autocomplete="list" aria-expanded={expanded}
        aria-controls={expanded ? `${id}-list` : undefined}
        aria-activedescendant={expanded && active >= 0 ? optionId(active) : undefined}
        autoComplete="off" value={group} maxLength={100} placeholder="未分组"
        onClick={() => setOpen(true)}
        onChange={event => { change(event.target.value); setActive(-1); setFiltering(true); setOpen(true); }}
        onKeyDown={event => {
          if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && options.length) {
            event.preventDefault();
            setOpen(true);
            setActive(current => event.key === 'ArrowDown'
              ? Math.min(current + 1, options.length - 1)
              : current < 0 ? options.length - 1 : Math.max(current - 1, 0));
          } else if (event.key === 'Enter' && expanded && options[active]) {
            event.preventDefault();
            choose(options[active]);
          } else if (event.key === 'Escape' && expanded) {
            event.preventDefault();
            event.stopPropagation();
            close();
          }
        }}/>
    </label>
    {names.length > 0 && <button type="button" className="group-options icon-button" aria-label="显示已有分组" tabIndex={-1}
      onPointerDown={event => event.preventDefault()} onClick={() => {
        input.current?.focus();
        if (expanded) close();
        else { setFiltering(false); setOpen(true); }
      }}><Icon name="down" size={14}/></button>}
    {expanded && <ul id={`${id}-list`} role="listbox" aria-label="已有分组" className="group-options-list">
      {options.map((name, index) => <li key={name} id={optionId(index)} role="option" aria-selected={active === index}
        onPointerDown={event => event.preventDefault()} onClick={() => choose(name)}>{name}</li>)}
    </ul>}
  </div>;
}

export function ConnectionForm({ mode, original, initialGroup, persistent, close, submit, profiles, groups }: {
  mode: 'direct' | 'save' | 'edit' | 'duplicate';
  original?: Profile;
  initialGroup?: string;
  profiles: Profile[];
  groups: string[];
  persistent: boolean;
  close: () => void;
  submit: (connection: Connection, group: string, edit: SecretEdit) => Promise<void>;
}) {
  const [connection, setConnection] = useState<Connection>(() => original
    ? { name: mode === 'duplicate' ? `${original.name} 副本` : original.name, host: original.host, port: original.port,
      username: original.username, auth: original.auth, keyPath: original.keyPath, jumpProfile: original.jumpProfile }
    : blank);
  const [group, setGroup] = useState(original?.group ?? initialGroup ?? '');
  const [secret, setSecret] = useState('');
  const [edit, setEdit] = useState<'keep' | 'clear' | 'replace'>(original?.hasSecret ? 'keep' : 'replace');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const initialFocus = useRef<HTMLInputElement>(null);
  const direct = mode === 'direct';
  const title = { direct: '临时直连', save: '新建会话', edit: '编辑会话', duplicate: '复制会话' }[mode];
  const changed = original && (
    original.host.toLowerCase() !== connection.host.trim().toLowerCase()
    || original.port !== connection.port || original.auth !== connection.auth
    || original.username !== connection.username.trim()
    || original.auth === 'key' && original.keyPath !== connection.keyPath.trim()
  );
  const effectiveEdit = changed && edit === 'keep' ? 'clear' : edit;
  const field = <K extends keyof Connection>(key: K, value: Connection[K]) => setConnection(previous => ({ ...previous, [key]: value }));

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    void submit(connection, group.trim(), effectiveEdit === 'replace' && secret ? { action: 'replace', value: secret } : { action: effectiveEdit === 'keep' ? 'keep' : 'clear' })
      .catch(reason => setError(String(reason))).finally(() => setBusy(false));
  };

  return <Dialog title={title} close={close} initialFocus={initialFocus}>
    <form className="dialog-body" onSubmit={save}>
      <div className="fields">
        <label>{direct ? '显示名称（可选）' : '会话名称'}<input ref={direct ? undefined : initialFocus} value={connection.name} required={!direct} maxLength={100} placeholder="例如 production" onChange={e => field('name', e.target.value)}/></label>
        {!direct && <GroupField group={group} change={setGroup} groups={groups}/>}
        <label className="host-input">主机<input ref={direct ? initialFocus : undefined} value={connection.host} required maxLength={253} placeholder="hostname 或 IP" onChange={e => field('host', e.target.value)}/></label>
        <label>端口<input type="number" min="1" max="65535" value={connection.port || ''} required onChange={e => field('port', Number(e.target.value))}/></label>
        <label>用户名<input value={connection.username} required maxLength={256} placeholder="例如 ops" onChange={e => field('username', e.target.value)}/></label>
        <label>认证方式<select value={connection.auth} onChange={e => { field('auth', e.target.value as Connection['auth']); setSecret(''); }}><option value="password">密码</option><option value="key">私钥</option><option value="agent">SSH Agent</option></select></label>
        {connection.auth === 'key' && <label className="full">私钥文件<input value={connection.keyPath} required placeholder="本机私钥文件的绝对路径" onChange={e => field('keyPath', e.target.value)}/></label>}
        <label className="full">跳板主机<select value={connection.jumpProfile ?? ''}
          onChange={event => field('jumpProfile', event.target.value || undefined)}>
          <option value="">直接连接</option>
          {profiles.filter(profile => profile.id !== original?.id && !profile.jumpProfile).map(profile => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
        </select></label>
        {connection.auth !== 'agent' && original?.hasSecret && <label className="full">已保存凭据<select value={effectiveEdit} onChange={e => setEdit(e.target.value as typeof edit)}>
          {!changed && <option value="keep">保留凭据</option>}<option value="replace">替换凭据</option><option value="clear">清除凭据</option>
        </select></label>}
        {connection.auth !== 'agent' && effectiveEdit === 'replace' && <label className="full">{connection.auth === 'key' ? '私钥口令（可选）' : '密码'}
          <input type="password" autoComplete="off" value={secret} maxLength={16384}
            placeholder={connection.auth === 'password' ? '留空可在连接时输入' : ''} onChange={e => setSecret(e.target.value)}/>
        </label>}
      </div>
      {!direct && <p className="muted">{changed && edit === 'keep'
        ? '连接身份发生变化，旧凭据将被清除。'
        : persistent ? '凭据使用 Windows DPAPI 按当前用户加密。' : '凭据仅保存在本次运行的内存中。'}</p>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="button-row"><button type="button" onClick={close}>取消</button><button className="primary" type="submit" disabled={busy}>{direct ? '连接' : '保存会话'}</button></div>
    </form>
  </Dialog>;
}

function SettingsCard({ icon, title, detail, children }: { icon: string; title: string; detail?: string; children: ReactNode }) {
  return <div className="card"><span className="cico"><Icon name={icon}/></span>
    <div className="ct"><b>{title}</b>{detail && <small>{detail}</small>}</div>
    <div className="val">{children}</div>
  </div>;
}

function SettingSwitch({ title, value, change }: { title: string; value: boolean; change: (enabled: boolean) => void }) {
  return <button type="button" className={`sw ${value ? 'on' : ''}`} role="switch" aria-label={title} aria-checked={value} onClick={() => change(!value)}/>;
}

const sections = [
  ['highlight', 'sparkle', '高亮规则'], ['terminal', 'settings', '外观'], ['logs', 'folder', '会话记录'],
  ['hosts', 'server', '主机'], ['snippets', 'terminal', '命令片段'], ['keys', 'edit', '键盘快捷键'],
  ['about', 'update', '关于'],
] as const;
type Section = typeof sections[number][0];
type Theme = 'dark' | 'light' | 'system';
export const defaultWindowTopmostShortcut = 'Ctrl+Shift+F12';
const shortcuts = [
  ['connect', '快捷连接', 'Ctrl+Shift+T'], ['commands', '命令面板', 'Ctrl+Shift+P'],
  ['sidebar', '主机侧栏', 'Ctrl+B'], ['files', '文件传输', 'Ctrl+Shift+E'],
  ['zoom', '放大窗格', 'Ctrl+Shift+Z'], ['settings', '打开设置', 'Ctrl+,'], ['close', '关闭标签', 'Ctrl+Shift+W'],
  ['alwaysOnTop', '窗口置顶', defaultWindowTopmostShortcut],
];

export function shortcutBinding(bindings: Record<string, string>, id: string, standard: string) {
  if (id === 'alwaysOnTop' && !bindings[id] && shortcuts.some(([other, , fallback]) =>
    other !== id && (bindings[other] ?? fallback) === standard)) return undefined;
  return bindings[id] ?? standard;
}
type Snippet = { name: string; text: string };

export function SettingsForm({ settings, bridge, close, saveSettings, theme, changeTheme, initialSection, statusVisible,
  changeStatus, dim, changeDim, restoreEnabled, changeRestore, profiles, editProfile, snippets, changeSnippets, bindings, changeBindings, update, showUpdate }: {
  settings: Settings; bridge: Bridge; close: () => void; saveSettings: (update: (current: Settings) => Settings) => Promise<void>;
  theme: Theme; changeTheme: (value: Theme) => void; initialSection?: Section;
  statusVisible: boolean; changeStatus: (value: boolean) => void;
  dim: boolean; changeDim: (value: boolean) => void; restoreEnabled: boolean; changeRestore: (value: boolean) => void;
  profiles: Profile[]; editProfile: (profile?: Profile) => void;
  snippets: Snippet[]; changeSnippets: (values: Snippet[]) => void;
  bindings: Record<string, string>; changeBindings: (values: Record<string, string>) => void;
  update: UpdateSnapshot; showUpdate: () => void;
}) {
  const original = useRef(settings).current;
  const [draft, setDraft] = useState(original);
  const [section, setSection] = useState<Section>(initialSection ?? 'highlight');
  const [recording, setRecording] = useState('');
  const [snippet, setSnippet] = useState<Snippet>({ name: '', text: '' });
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (recording) {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === 'Escape') { setRecording(''); return; }
        if (['Control', 'Meta', 'Alt', 'Shift'].includes(event.key)) return;
        const chord = [event.ctrlKey || event.metaKey ? 'Ctrl' : '', event.altKey ? 'Alt' : '', event.shiftKey ? 'Shift' : '', event.key.length === 1 ? event.key.toUpperCase() : event.key].filter(Boolean).join('+');
        if (!(event.ctrlKey || event.metaKey || event.altKey)) { setError('请使用包含 Ctrl 或 Alt 的组合键'); return; }
        if (shortcuts.some(([id, , standard]) => id !== recording && shortcutBinding(bindings, id, standard) === chord)) {
          setError('该快捷键已经分配'); return;
        }
        changeBindings({ ...bindings, [recording]: chord });
        setError('');
        setRecording('');
      } else if (event.key === 'Escape') close();
    };
    window.addEventListener('keydown', handle, true);
    return () => window.removeEventListener('keydown', handle, true);
  }, [recording, bindings, changeBindings, close]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [validation, setValidation] = useState('');
  const [preview, setPreview] = useState<HighlightSpan[][]>();
  const [selectedSet, setSelectedSet] = useState('');
  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => void bridge.validateRules(draft.rules, highlightExamples, draft.highlight).then(result => {
      if (current) { setValidation(''); setPreview(result); }
    }).catch(reason => { if (current) setValidation(String(reason)); }), 175);
    return () => { current = false; clearTimeout(timer); };
  }, [bridge, draft.rules, draft.highlight]);
  const keys = useRef(draft.rules.map(() => newId()));
  const rule = (index: number, value: Partial<Rule>) => {
    setSelectedSet('');
    setDraft(previous => ({ ...previous, rules: previous.rules.map((item, i) => i === index ? { ...item, ...value } : item) }));
  };
  const chooseSet = (index: number) => {
    const selected = ruleSets[index];
    const rules = selected.rules.map(item => ({ ...item }));
    keys.current = rules.map(() => newId());
    setSelectedSet(selected.name);
    setDraft(previous => ({ ...previous, rules }));
  };
  const addRule = (item: Rule) => {
    if (draft.rules.length >= 64) return;
    keys.current.push(newId());
    setSelectedSet('');
    setDraft(previous => ({ ...previous, rules: [...previous.rules, item] }));
  };
  const log = (value: Partial<Settings['logs']>) => setDraft(previous => ({ ...previous, logs: { ...previous.logs, ...value } }));
  const move = (index: number, difference: number) => {
    const next = index + difference;
    [keys.current[index], keys.current[next]] = [keys.current[next], keys.current[index]];
    const rules = [...draft.rules];
    [rules[index], rules[next]] = [rules[next], rules[index]];
    setDraft({ ...draft, rules });
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    const logChanges = Object.fromEntries(Object.entries(draft.logs)
      .filter(([key, value]) => original.logs[key as keyof Settings['logs']] !== value));
    void saveSettings(current => ({
      fontSize: draft.fontSize === original.fontSize ? current.fontSize : draft.fontSize,
      defaultLocalShell: draft.defaultLocalShell === original.defaultLocalShell ? current.defaultLocalShell : draft.defaultLocalShell,
      highlight: draft.highlight === original.highlight ? current.highlight : draft.highlight,
      rules: draft.rules === original.rules ? current.rules : draft.rules,
      logs: { ...current.logs, ...logChanges },
    })).then(close).catch(reason => setError(String(reason))).finally(() => setBusy(false));
  };

  return <form className="settings-page settings" aria-label="设置" onSubmit={save}>
    <nav className="set-nav" aria-label="设置区域">
      {sections.map(([id, icon, title]) => <button key={id} className={section === id ? 'on' : ''} type="button" onClick={() => setSection(id)}>
        <Icon name={icon}/>{title}
      </button>)}
    </nav>
    <div className="set-body"><div className="set-inner">
    <h1>{sections.find(([id]) => id === section)?.[2]}</h1>
    {section === 'terminal' && <>
      <h2 className="sec-t">主题</h2>
      <div className="theme-row">{(['dark', 'light', 'system'] as const).map((value, index) => <button type="button" className={`theme-opt ${theme === value ? 'on' : ''}`}
        key={value} aria-label={['深色', '浅色', '跟随系统'][index]} aria-pressed={theme === value} onClick={() => changeTheme(value)}>
        <div className={`tprev ${value === 'system' ? 'system-preview' : ''}`} data-theme={value === 'system' ? undefined : value}><i/><div><span>ops@gw-01:~$</span> uptime<br/><span className="c-e">ERROR</span> <span className="c-w">WARN</span> <span className="theme-info">INFO</span></div></div>
        <span>{['深色', '浅色', '跟随系统'][index]}</span>
      </button>)}</div>
      <h2 className="sec-t">文本</h2>
      <SettingsCard icon="terminal" title="字号" detail="终端与日志的显示字号">
        <input aria-label="终端字号" type="range" min={minFontSize} max={maxFontSize}
          value={draft.fontSize} onChange={event => setDraft({ ...draft, fontSize: Number(event.target.value) })}/>
        <span className="mono">{draft.fontSize}px</span>
      </SettingsCard>
      <SettingsCard icon="terminal" title="字体" detail="优先使用 Cascadia Mono，缺失时回退到系统等宽字体"><span className="mono">Cascadia Mono</span></SettingsCard>
      {navigator.userAgent.includes('Windows') && <SettingsCard icon="terminal" title="默认本地 Shell" detail="用于「新建本地终端」">
        <select aria-label="默认本地 Shell" value={draft.defaultLocalShell}
          onChange={event => setDraft({ ...draft, defaultLocalShell: event.target.value as LocalShell })}>
          {localShellOptions.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
        </select>
      </SettingsCard>}
      <h2 className="sec-t">窗口</h2>
      <SettingsCard icon="one" title="显示状态栏" detail="连接、延迟、高亮与记录状态">
        <SettingSwitch title="显示状态栏" value={statusVisible} change={changeStatus}/>
      </SettingsCard>
      <SettingsCard icon="four" title="淡化非活动窗格" detail="分屏时让当前窗格更突出">
        <SettingSwitch title="淡化非活动窗格" value={dim} change={changeDim}/>
      </SettingsCard>
      <SettingsCard icon="refresh" title="启动时恢复上次会话" detail="保留标签与分屏布局，按 Enter 快速重连">
        <SettingSwitch title="启动时恢复上次会话" value={restoreEnabled} change={changeRestore}/>
      </SettingsCard>
    </>}
    {section === 'highlight' && <section>
      <div className="card"><Icon name="sparkle"/><div className="ct"><b>启用关键字高亮</b><small>运行 Vim、top 等全屏程序时自动暂停</small></div>
        <button type="button" className={`sw ${draft.highlight ? 'on' : ''}`} role="switch" aria-label="启用全局高亮" aria-checked={draft.highlight}
          onClick={() => setDraft({ ...draft, highlight: !draft.highlight })}/></div>
      <h2 className="sec-t">高亮方案（规则集）</h2>
      <div className="preset-row">{ruleSets.map((item, index) => <button type="button" className="preset-chip" key={item.name}
        aria-pressed={selectedSet === item.name} onClick={() => chooseSet(index)}>{item.name}</button>)}</div>
      <h2 className="sec-t">快速添加常用规则<button type="button" className="btn sm" onClick={() => chooseSet(0)}>恢复默认</button></h2>
      <div className="preset-row">{presets.map(item => <button type="button" className="preset-chip" disabled={draft.rules.length >= 64} key={item.name}
        onClick={() => addRule(item)}><span className="preset-dot" style={{ background: item.color }}/>+ {item.name}</button>)}</div>
      <h2 className="sec-t">规则列表<button type="button" className="btn sm" disabled={draft.rules.length >= 64}
        onClick={() => addRule({ enabled: true, pattern: '', regex: false, scope: 'word', color: '#80d6ae' })}>添加规则</button></h2>
      <div className="rules">
        {draft.rules.map((item, index) => <div className={`rule ${ruleError(item) ? 'bad' : ''}`} key={keys.current[index]}>
          <input aria-label={`颜色 ${index + 1}`} type="color" value={item.color} onChange={e => rule(index, { color: e.target.value })}/>
          <input aria-label={`规则 ${index + 1} 名称`} placeholder="名称" maxLength={80} value={item.name ?? ''} onChange={event => rule(index, { name: event.target.value })}/>
          <select aria-label={`匹配类型 ${index + 1}`} value={item.regex ? 'regex' : 'word'} onChange={e => rule(index, { regex: e.target.value === 'regex' })}><option value="word">关键词</option><option value="regex">正则</option></select>
          <input aria-label={`匹配内容 ${index + 1}`} className="rule-pattern" value={item.pattern} onChange={e => rule(index, { pattern: e.target.value })}/>
          <select aria-label={`着色范围 ${index + 1}`} value={item.scope} onChange={e => rule(index, { scope: e.target.value as Rule['scope'] })}><option value="word">仅匹配项</option><option value="line">整行</option></select>
          <button type="button" className={`ib ${item.caseSensitive ? 'on' : ''}`} aria-label={`规则 ${index + 1} 区分大小写`} aria-pressed={Boolean(item.caseSensitive)}
            onClick={() => rule(index, { caseSensitive: !item.caseSensitive })}>Aa</button>
          <button type="button" className={`sw ${item.enabled ? 'on' : ''}`} role="switch" aria-label={`启用规则 ${index + 1}`}
            aria-checked={item.enabled} onClick={() => rule(index, { enabled: !item.enabled })}/>
          <IconButton icon="up" label={`上移规则 ${index + 1}`} disabled={index === 0} onClick={() => move(index, -1)}/>
          <IconButton icon="down" label={`下移规则 ${index + 1}`} disabled={index === draft.rules.length - 1} onClick={() => move(index, 1)}/>
          <IconButton icon="trash" label={`删除规则 ${index + 1}`} onClick={() => { keys.current.splice(index, 1); setDraft({ ...draft, rules: draft.rules.filter((_, i) => i !== index) }); }}/>
        </div>)}
      </div>
      {validation && <p className="error" role="status">{validation}</p>}
      <h2 className="sec-t">实时预览</h2>
      <div className="hl-preview" aria-label="规则示例">{highlightExamples.map((line, i) => <div className="preview-line" key={line}>
        {preview?.[i]?.map((span, j) => <span key={j} style={{ color: span.color ?? undefined }}>{span.text}</span>) ?? line}
      </div>)}</div>
    </section>}
    {section === 'logs' && <section>
      <SettingsCard icon="file" title="自动记录会话" detail="每次连接写入独立档案，滚动分卷可合并导出">
        <SettingSwitch title="自动记录会话" value={draft.logs.enabled} change={enabled => log({ enabled })}/>
      </SettingsCard>
      <SettingsCard icon="folder" title="保存位置">
        <input aria-label="日志目录" className="mono" value={draft.logs.directory} placeholder="默认应用数据目录 / logs" onChange={event => log({ directory: event.target.value })}/>
        <button className="btn" type="button" onClick={() => void bridge.openLogs().catch(reason => setError(String(reason)))}>打开</button>
      </SettingsCard>
      <SettingsCard icon="file" title="去除颜色控制符" detail="保存为纯文本，便于 grep 与归档">
        <SettingSwitch title="去除颜色控制符" value={draft.logs.stripAnsi} change={stripAnsi => log({ stripAnsi })}/>
      </SettingsCard>
      <SettingsCard icon="file" title="单个文件上限" detail="超过后自动轮转">
        <input aria-label="单个文件上限" type="number" min={1} max={2048} required value={draft.logs.rotateMb || ''}
          onChange={event => log({ rotateMb: Number(event.target.value) })}/><span>MB</span>
      </SettingsCard>
      <SettingsCard icon="file" title="记录日期时间">
        <SettingSwitch title="记录日期时间" value={draft.logs.timestamps} change={timestamps => log({ timestamps })}/>
      </SettingsCard>
      <p className="note">日志设置在新连接建立时生效。</p>
    </section>}
    {section === 'hosts' && <>
      {profiles.map(profile => <div className="card" key={profile.id}><Icon name="server"/><div className="ct"><b>{profile.name}</b><small>{profile.username}@{profile.host}:{profile.port}</small></div>
        <button className="btn" type="button" onClick={() => editProfile(profile)}>编辑</button></div>)}
      <button type="button" className="btn" onClick={() => editProfile()}>新建主机</button>
    </>}
    {section === 'snippets' && <>
      <div className="snip-add">
        <input aria-label="片段名称" placeholder="片段名称" value={snippet.name} onChange={event => setSnippet({ ...snippet, name: event.target.value })}/>
        <input className="mono" aria-label="片段命令" placeholder="命令" value={snippet.text} onChange={event => setSnippet({ ...snippet, text: event.target.value })}/>
        <button className="btn primary" type="button" disabled={!snippet.name.trim() || !snippet.text} onClick={() => {
          changeSnippets([...snippets.filter(item => item.name !== snippet.name.trim()), { ...snippet, name: snippet.name.trim() }]);
          setSnippet({ name: '', text: '' });
        }}>保存片段</button>
      </div>
      {snippets.map(item => <div className="card" key={item.name}><span className="ct"><b>{item.name}</b><small className="mono">{item.text}</small></span>
        <button className="btn" type="button" onClick={() => setSnippet(item)}>编辑</button>
        <IconButton icon="trash" label={`删除 ${item.name}`} onClick={() => changeSnippets(snippets.filter(value => value !== item))}/>
      </div>)}
    </>}
    {section === 'keys' && <div className="kbd-list">{shortcuts.map(([id, title, standard]) => <div className="kbd-row" key={id}>
      <span>{title}</span><button type="button" className={`kbd-key ${recording === id ? 'rec' : ''}`} aria-label={`录制 ${title}`} onClick={() => setRecording(id)}>
        {recording === id ? '请按组合键' : shortcutBinding(bindings, id, standard) ?? '未设置'}</button>
    </div>)}</div>}
    {section === 'about' && <>
      <div className="card"><Icon name="terminal"/><span className="ct"><b>Terminal</b><small>v{update.current}</small></span>
        <button type="button" className="btn" onClick={showUpdate}>检查更新</button>
      </div>
    </>}
    {error && <p className="error" role="alert">{error}</p>}
    <div className="button-row"><button className="btn" type="button" onClick={close}>关闭</button>
      {['highlight', 'terminal', 'logs'].includes(section) && <button type="submit" className="btn primary" disabled={busy || draft.rules.some(ruleError) || Boolean(validation)}>保存设置</button>}
    </div>
    </div></div>
  </form>;
}

function ruleError(rule: Rule) {
  if (!rule.enabled) return false;
  if (!rule.pattern.trim()) return true;
  if (!rule.regex) return false;
  try { new RegExp(rule.pattern); return false; } catch { return true; }
}

function preset(name: string, pattern: string, color: string): Rule {
  return { name, pattern, color, enabled: true, regex: true, scope: 'word' };
}

const ruleSets = [
  { name: '通用日志', rules: [
    preset('错误', String.raw`\b(?:ERROR|FATAL)\b|timed out|refused|Exception|curl: \(\d+\)`, '#e58a8a'),
    preset('警告', String.raw`\bWARN(?:ING)?\b`, '#dfb873'),
    preset('信息', String.raw`\bINFO\b|recovered|accepted|healthy|committed|active \(running\)|200 OK`, '#7fc4a4'),
    preset('调试', String.raw`\b(?:DEBUG|TRACE)\b`, '#7c818b'),
  ] },
  { name: 'HTTP 接口', rules: [
    preset('5xx / 错误', String.raw`\b5\d{2}\b|\bERROR\b|timed out`, '#e58a8a'),
    preset('4xx / 警告', String.raw`\b4\d{2}\b|\bWARN\b`, '#dfb873'),
    preset('2xx 成功', String.raw`\b200 OK\b|\b20[014]\b|\bINFO\b`, '#7fc4a4'),
    preset('Trace / 方法', String.raw`\b(?:GET|POST|PUT|DELETE)\b|trace(?:Id)?=[a-zA-Z0-9_-]+`, '#6ab7e8'),
  ] },
  { name: '编译构建', rules: [
    preset('编译失败', String.raw`\b(?:ERROR|FAIL|FAILED|Exception)\b`, '#e58a8a'),
    preset('告警提示', String.raw`\b(?:WARN|WARNING|deprecated)\b`, '#dfb873'),
    preset('通过完成', String.raw`\b(?:PASS|PASSED|DONE|OK|built in)\b`, '#7fc4a4'),
  ] },
];

const presets = [
  preset('HTTP 状态码', String.raw`\b[45]\d{2}\b|\b200 OK\b`, '#d697e8'),
  preset('IP 与端口', String.raw`\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b`, '#6ab7e8'),
  preset('Trace ID', String.raw`trace(?:Id)?=[a-zA-Z0-9_-]+`, '#7cc9c9'),
  preset('耗时毫秒', String.raw`\b\d+(?:\.\d+)?ms\b`, '#e3a678'),
];
const highlightExamples = [
  '13:02:10.145  router     INFO  POST /api/v2/orders/confirm  200 OK  42ms  trace=8a1c02',
  '13:02:12.033  worker     ERROR upstream pay-service timed out after 1500ms',
  '13:02:12.940  ratelimit  WARN  burst queue at 72% capacity (HTTP 429)',
  '13:02:17.304  metrics    DEBUG buffer flushed  active_conns=614',
];
