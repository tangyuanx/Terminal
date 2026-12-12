import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type { Bridge } from './bridge';
import { Icon, IconButton } from './icons';
import { fuzzy, newId } from './panes';
import type { Connection, Profile, Rule, SecretEdit, Settings } from './types';

export function Dialog({ title, close, children, wide = false }: { title: string; close: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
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

export function ConnectionForm({ mode, original, persistent, close, submit }: {
  mode: 'direct' | 'save' | 'edit' | 'duplicate';
  original?: Profile;
  persistent: boolean;
  close: () => void;
  submit: (connection: Connection, group: string, edit: SecretEdit) => Promise<void>;
}) {
  const [connection, setConnection] = useState<Connection>(() => original
    ? { name: mode === 'duplicate' ? `${original.name} 副本` : original.name, host: original.host, port: original.port,
      username: original.username, auth: original.auth, keyPath: original.keyPath }
    : blank);
  const [group, setGroup] = useState(original?.group ?? '');
  const [secret, setSecret] = useState('');
  const [edit, setEdit] = useState<'keep' | 'clear' | 'replace'>(original?.hasSecret ? 'keep' : 'replace');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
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
    void submit(connection, group, effectiveEdit === 'replace' && secret ? { action: 'replace', value: secret } : { action: effectiveEdit === 'keep' ? 'keep' : 'clear' })
      .catch(reason => setError(String(reason))).finally(() => setBusy(false));
  };

  return <Dialog title={title} close={close}>
    <form className="dialog-body" onSubmit={save}>
      <div className="fields">
        <label>{direct ? '显示名称（可选）' : '会话名称'}<input value={connection.name} autoFocus={!direct} required={!direct} maxLength={100} placeholder="例如 production" onChange={e => field('name', e.target.value)}/></label>
        {!direct && <label>分组<input value={group} maxLength={100} placeholder="未分组" onChange={e => setGroup(e.target.value)}/></label>}
        <label className="host-input">主机<input autoFocus={direct} value={connection.host} required maxLength={253} placeholder="hostname 或 IP" onChange={e => field('host', e.target.value)}/></label>
        <label>端口<input type="number" min="1" max="65535" value={connection.port || ''} required onChange={e => field('port', Number(e.target.value))}/></label>
        <label>用户名<input value={connection.username} required maxLength={256} placeholder="例如 ops" onChange={e => field('username', e.target.value)}/></label>
        <label>认证方式<select value={connection.auth} onChange={e => { field('auth', e.target.value as Connection['auth']); setSecret(''); }}><option value="password">密码</option><option value="key">私钥</option></select></label>
        {connection.auth === 'key' && <label className="full">私钥文件<input value={connection.keyPath} required placeholder="本机私钥文件的绝对路径" onChange={e => field('keyPath', e.target.value)}/></label>}
        {original?.hasSecret && <label className="full">已保存凭据<select value={effectiveEdit} onChange={e => setEdit(e.target.value as typeof edit)}>
          {!changed && <option value="keep">保留凭据</option>}<option value="replace">替换凭据</option><option value="clear">清除凭据</option>
        </select></label>}
        {effectiveEdit === 'replace' && <label className="full">{connection.auth === 'key' ? '私钥口令（可选）' : '密码'}
          <input type="password" autoComplete="off" value={secret} maxLength={16384} required={direct && connection.auth === 'password'}
            placeholder={connection.auth === 'password' && !direct ? '留空可在连接时输入' : ''} onChange={e => setSecret(e.target.value)}/>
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

export function CredentialForm({ profile, close, submit }: { profile: Connection; close: () => void; submit: (secret?: string) => void }) {
  const [value, setValue] = useState('');
  const password = profile.auth === 'password';
  return <Dialog title={password ? '输入 SSH 密码' : '输入私钥口令'} close={close}><form className="dialog-body" onSubmit={event => { event.preventDefault(); submit(value || undefined); }}>
    <p className="muted">{profile.username}@{profile.host}:{profile.port}</p>
    <label>{password ? '密码' : '口令（可选）'}<input type="password" autoComplete="off" autoFocus required={password} value={value} onChange={event => setValue(event.target.value)}/></label>
    <div className="button-row"><button type="button" onClick={close}>取消</button><button className="primary" type="submit">连接</button></div>
  </form></Dialog>;
}

export function QuickConnect({ profiles, close, select, direct }: { profiles: Profile[]; close: () => void; select: (profile: Profile) => void; direct: () => void }) {
  const [query, setQuery] = useState('');
  const [focused, setFocused] = useState(0);
  const matches = profiles.filter(profile => fuzzy(`${profile.name} ${profile.group} ${profile.username}@${profile.host} ${profile.port}`, query));
  return <Dialog title="快捷连接" close={close}><div className="dialog-body"
    onKeyDown={event => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setFocused(index => Math.min(Math.max(0, matches.length - 1), Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1))));
      }
      if (event.key === 'Enter' && event.target instanceof HTMLInputElement && matches[focused]) { event.preventDefault(); select(matches[focused]); }
    }}>
    <label className="search-field"><Icon name="search"/><input autoFocus aria-label="搜索保存的会话" placeholder="搜索名称、主机或分组" value={query} onChange={event => { setQuery(event.target.value); setFocused(0); }}/></label>
    <div className="quick-list">
      {matches.map((profile, index) => <button key={profile.id} className={index === focused ? 'quick-active' : ''} onClick={() => select(profile)}>
        <Icon name="server"/><span><strong>{profile.name}</strong><small>{profile.group || '未分组'} · {profile.username}@{profile.host}:{profile.port}</small></span><Icon name="chevron"/>
      </button>)}
      {matches.length === 0 && <p className="muted">{profiles.length ? '没有匹配的会话' : '还没有保存的会话'}</p>}
    </div>
    <div className="button-row"><button onClick={direct}><Icon name="bolt"/> 临时直连</button></div>
  </div></Dialog>;
}

export function SettingsForm({ settings, bridge, close, saved }: { settings: Settings; bridge: Bridge; close: () => void; saved: (settings: Settings) => void }) {
  const [draft, setDraft] = useState(() => structuredClone(settings));
  const [section, setSection] = useState<'terminal' | 'highlight' | 'logs'>('terminal');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const keys = useRef(draft.rules.map(() => newId()));
  const rule = (index: number, value: Partial<Rule>) => setDraft(previous => ({ ...previous, rules: previous.rules.map((item, i) => i === index ? { ...item, ...value } : item) }));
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
    void bridge.saveSettings(draft).then(() => saved(draft)).catch(reason => setError(String(reason))).finally(() => setBusy(false));
  };

  return <Dialog title="设置" close={close} wide><form className="dialog-body" onSubmit={save}>
    <div className="settings-tabs">
      <button type="button" aria-pressed={section === 'terminal'} onClick={() => setSection('terminal')}>终端</button>
      <button type="button" aria-pressed={section === 'highlight'} onClick={() => setSection('highlight')}>ANSI 高亮</button>
      <button type="button" aria-pressed={section === 'logs'} onClick={() => setSection('logs')}>会话日志</button>
    </div>
    {section === 'terminal' && <section className="settings-section"><h3>字体</h3><label className="number-label">终端字号<input aria-label="终端字号" type="number" min={9} max={30} value={draft.fontSize || ''} required onChange={e => setDraft({ ...draft, fontSize: Number(e.target.value) })}/><span>px</span></label></section>}
    {section === 'highlight' && <section className="settings-section">
      <h3>输出高亮</h3>
      <label className="check"><input type="checkbox" checked={draft.highlight} onChange={event => setDraft({ ...draft, highlight: event.target.checked })}/>启用全局高亮</label>
      <p className="muted">规则从上到下匹配，重叠时优先采用第一条。多关键词用 | 分隔。</p>
      <div className="rules">
        {draft.rules.map((item, index) => <div className="rule" key={keys.current[index]}>
          <input aria-label={`启用规则 ${index + 1}`} type="checkbox" checked={item.enabled} onChange={e => rule(index, { enabled: e.target.checked })}/>
          <select aria-label={`匹配类型 ${index + 1}`} value={item.regex ? 'regex' : 'word'} onChange={e => rule(index, { regex: e.target.value === 'regex' })}><option value="word">关键词</option><option value="regex">正则</option></select>
          <input aria-label={`匹配内容 ${index + 1}`} className="rule-pattern" value={item.pattern} onChange={e => rule(index, { pattern: e.target.value })}/>
          <input aria-label={`颜色 ${index + 1}`} type="color" value={item.color} onChange={e => rule(index, { color: e.target.value })}/>
          <select aria-label={`着色范围 ${index + 1}`} value={item.scope} onChange={e => rule(index, { scope: e.target.value as Rule['scope'] })}><option value="word">仅匹配项</option><option value="line">整行</option></select>
          <IconButton icon="up" label={`上移规则 ${index + 1}`} disabled={index === 0} onClick={() => move(index, -1)}/>
          <IconButton icon="down" label={`下移规则 ${index + 1}`} disabled={index === draft.rules.length - 1} onClick={() => move(index, 1)}/>
          <IconButton icon="trash" label={`删除规则 ${index + 1}`} onClick={() => { keys.current.splice(index, 1); setDraft({ ...draft, rules: draft.rules.filter((_, i) => i !== index) }); }}/>
        </div>)}
      </div>
      <button type="button" disabled={draft.rules.length >= 64} onClick={() => {
        keys.current.push(newId());
        setDraft({ ...draft, rules: [...draft.rules, { enabled: true, pattern: '', regex: false, scope: 'word', color: '#80d6ae' }] });
      }}><Icon name="plus"/> 添加规则</button>
    </section>}
    {section === 'logs' && <section className="settings-section">
      <h3>记录输出</h3>
      <label className="check"><input type="checkbox" checked={draft.logs.enabled} onChange={e => log({ enabled: e.target.checked })}/>记录 SSH 会话输出</label>
      <label className="check"><input type="checkbox" checked={draft.logs.stripAnsi} onChange={e => log({ stripAnsi: e.target.checked })}/>剥离 ANSI 控制序列</label>
      <label className="check"><input type="checkbox" checked={draft.logs.timestamps} onChange={e => log({ timestamps: e.target.checked })}/>在每行添加日期时间</label>
      <label className="number-label">滚动阈值<input type="number" min={1} max={2048} required value={draft.logs.rotateMb || ''} onChange={e => log({ rotateMb: Number(e.target.value) })}/><span>MB</span></label>
      <label>日志目录<input value={draft.logs.directory} placeholder="默认应用数据目录 / logs" onChange={e => log({ directory: e.target.value })}/></label>
      <p className="muted">日志设置在新连接建立时生效。</p>
      <button type="button" onClick={() => void bridge.openLogs().catch(reason => setError(String(reason)))}><Icon name="folder"/> 打开已保存的日志目录</button>
    </section>}
    {error && <p className="error" role="alert">{error}</p>}
    <div className="button-row"><button type="button" onClick={close}>取消</button><button type="submit" className="primary" disabled={busy}>保存设置</button></div>
  </form></Dialog>;
}
