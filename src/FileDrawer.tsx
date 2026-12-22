import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { DragEvent, ReactNode } from 'react';
import type { FileEntry, TransferProgress } from './bridge';
import { bridge } from './bridge';
import { Dialog } from './Forms';
import { Icon, IconButton } from './icons';
import { newId, type Pane } from './panes';

const textFile = /\.(conf|ini|toml|ya?ml|json|sh|log|txt|md|env|csv|xml|service)$/i;
type Transfer = TransferProgress & { id: string; direction: 'up' | 'down'; name: string; state: 'queued' | 'active' | 'done' | 'failed'; speed?: number; error?: string };
const join = (path: string, name: string) => `${path.replace(/\/$/, '')}/${name}`;
const sizeLabel = (size: number) => size < 1024 ? `${size} B` : size < 1024 ** 2 ? `${(size / 1024).toFixed(1)} KB` : `${(size / 1024 ** 2).toFixed(1)} MB`;

export function saveDownload(name: string, payload: BlobPart, type: string) {
  const url = URL.createObjectURL(new Blob([payload], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function FileDrawer({ pane, header, pinned, open, dropped, location, transferActive,
  downloadDirectory, choosingDirectory, chooseDirectory, resetDirectory }: {
  pane: Pane; header: (actions?: ReactNode) => ReactNode; pinned: boolean; open: boolean;
  location?: { id: string; path: string };
  dropped?: { id: string; files: File[] }; transferActive: (pane: Pane, active: boolean) => void;
  downloadDirectory: string | null; choosingDirectory: boolean; chooseDirectory?: () => void; resetDirectory: () => void;
}) {
  const state = useSyncExternalStore(pane.subscribe, pane.snapshot);
  const session = pane.fileSession();
  const [path, setPath] = useState('.');
  const [pathInput, setPathInput] = useState('');
  const [pathEditing, setPathEditing] = useState(false);
  const [query, setQuery] = useState('');
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [newDir, setNewDir] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<FileEntry | null>(null);
  const [follow, setFollow] = useState(true);
  const [preview, setPreview] = useState<{ path: string; name: string; text: string; original: string; session: string } | null>(null);
  const [savedFile, setSavedFile] = useState('');
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const upload = useRef<HTMLInputElement>(null);
  const queue = useRef(Promise.resolve());
  const loaded = useRef({ session, path: '.' });
  const currentSession = useRef(session);
  currentSession.current = session;
  useEffect(() => {
    setPreview(null);
    setConfirm(null);
    setEntries([]);
    setError('');
    setPathInput('');
    setPathEditing(false);
    setPath('.');
    loaded.current = { session, path: '.' };
  }, [session]);
  useEffect(() => {
    if (follow && state.cwd && session) setPath(state.cwd);
  }, [state.cwd, follow, session]);
  useEffect(() => {
    if (!session || !open) return;
    let alive = true;
    setLoading(true); setError('');
    const next = loaded.current.session === session ? path : '.';
    void pane.files({ kind: 'list', path: next }).then(result => {
      if (!alive || result.kind !== 'listing') return;
      loaded.current = { session, path: result.path };
      setPathInput(result.path);
      setEntries(result.entries);
    }).catch(reason => { if (alive) setError(String(reason)); }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [pane, session, path, revision, open]);
  const active = transfers.some(item => item.state === 'queued' || item.state === 'active');
  useEffect(() => { transferActive(pane, active); }, [pane, active]);

  useEffect(() => {
    if (!location || !session) return;
    const directory = location.path.endsWith('/') ? location.path : location.path.slice(0, location.path.lastIndexOf('/')) || '/';
    setFollow(false);
    setPath(directory);
    setQuery('');
  }, [location?.id, session]);
  const change = (next: string) => {
    if (!next.trim()) return;
    if (path === next) setRevision(value => value + 1);
    else setPath(next);
  };
  const alter = async (request: Parameters<Pane['files']>[0]) => {
    const expected = session;
    setBusy(true); setError('');
    try {
      await pane.files(request);
      if (request.kind === 'save') setPreview(current => current?.path === request.path && current.session === expected ? { ...current, original: request.text } : current);
      if (currentSession.current === expected) setRevision(value => value + 1);
    } catch (reason) { if (currentSession.current === expected) setError(String(reason)); }
    finally { setBusy(false); }
  };
  const view = async (entry: FileEntry) => {
    if (!session) return;
    const file = join(loaded.current.path, entry.name);
    try {
      const result = await pane.files({ kind: 'preview', path: file });
      if (result.kind === 'text' && currentSession.current === session) setPreview({ path: file, name: entry.name, text: result.text, original: result.text, session });
    } catch (reason) { if (currentSession.current === session) setError(String(reason)); }
  };
  const begin = (name: string, direction: Transfer['direction'], total: number, task: (progress: (data: TransferProgress) => void) => Promise<void>) => {
    if (!session) return;
    const id = newId();
    const update = (change: Partial<Transfer>) => setTransfers(values => values.map(value => value.id === id ? { ...value, ...change } : value));
    setTransfers(values => [...values, { id, direction, name, transferred: 0, total, state: 'queued' }]);
    queue.current = queue.current.then(async () => {
      if (session !== currentSession.current) throw new Error('原 SSH 会话已断开');
      update({ state: 'active' });
      const start = performance.now();
      await task(progress => update({ ...progress, speed: progress.transferred * 1000 / Math.max(1, performance.now() - start) }));
      update({ state: 'done' });
    }).catch(reason => update({ state: 'failed', error: String(reason) }));
  };
  const uploadFiles = (files: File[]) => {
    if (!session) return;
    const directory = loaded.current.path;
    for (const file of files) {
      begin(file.name, 'up', file.size, async progress => {
        if (!file.name || /[\x00/]/.test(file.name) || file.name === '..' || file.name === '.') throw new Error('文件名无效');
        if (session !== currentSession.current) throw new Error('原 SSH 会话已断开');
        await pane.files({ kind: 'upload', path: join(directory, file.name), file }, progress);
        setRevision(value => value + 1);
      });
    }
  };
  useEffect(() => {
    if (dropped) uploadFiles(dropped.files);
  }, [dropped?.id]);
  const download = (file: string, name: string, size: number) => {
    begin(name, 'down', size, async progress => {
      const data = await pane.files({ kind: 'download', path: file, directory: downloadDirectory }, progress);
      if (data.kind === 'download') setSavedFile(data.path);
    });
  };
  const catchDrop = (event: DragEvent) => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault(); event.stopPropagation(); setDragging(false);
    uploadFiles(Array.from(event.dataTransfer.files));
  };
  const parts = pathInput.startsWith('/') ? loaded.current.path.split('/').filter(Boolean) : [];
  const fileRows = entries.filter(entry => entry.name.toLowerCase().includes(query.trim().toLowerCase()));
  return <aside className={`sidebar ${pinned ? '' : 'overlay'} ${dragging ? 'sftp-dropping' : ''}`} aria-label="文件传输抽屉" hidden={!open}
    onDragOver={event => { if (session && event.dataTransfer.types.includes('Files')) { event.preventDefault(); setDragging(true); } }}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false); }}
    onDrop={catchDrop}>
    {header(session ? <>
      <IconButton icon="link" label="跟随终端目录" pressed={follow} onClick={() => setFollow(!follow)}/>
      <IconButton icon="upload" label="上传本地文件" onClick={() => upload.current?.click()}/>
      <IconButton icon="plus" label="新建文件夹" pressed={newDir !== null} onClick={() => setNewDir(newDir === null ? '' : null)}/>
    </> : undefined)}
    {!session ? <div className="pal-empty">{state.target?.local
      ? '当前为本地终端会话，无需 SFTP 传输。切换到 SSH 标签即可管理远端文件。'
      : '切换到已连接的 SSH 终端标签即可浏览与传输文件。'}</div> : <>
      <input hidden type="file" multiple ref={upload} onChange={event => {
        uploadFiles(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = '';
      }}/>
      {pathEditing ? <form className="sftp-bar" onSubmit={event => { event.preventDefault(); change(pathInput); setPathEditing(false); }}>
        <input autoFocus aria-label="远端路径" placeholder="远端路径" value={pathInput} onChange={event => setPathInput(event.target.value)}
          onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setPathEditing(false); setPathInput(loaded.current.path); } }}/>
        <button className="btn sm" type="submit">转到</button>
      </form> : <div className="sftp-location">
        <div className="sftp-crumb" aria-label="远端面包屑">
          <span title={state.target?.connection.host}>{state.target?.connection.host}:</span>
          <button onClick={() => change('.')}>~</button>
          {parts.map((part, i) => <span key={i}><button onClick={() => change('/' + parts.slice(0, i + 1).join('/'))}>/{part}</button></span>)}
        </div>
        <IconButton icon="edit" label="输入远端路径" onClick={() => setPathEditing(true)}/>
        <IconButton icon="refresh" label="刷新目录" onClick={() => setRevision(value => value + 1)}/>
      </div>}
      <div className="sftp-bar"><input aria-label="过滤当前目录" placeholder="过滤当前目录…" value={query} onChange={event => setQuery(event.target.value)}/></div>
      {chooseDirectory && <div className="sftp-download-directory">
        <button type="button" className="btn sm" aria-label="选择本地下载目录"
          title="选择本地下载目录" onClick={chooseDirectory} disabled={choosingDirectory}>
          <Icon name="folder" size={13}/>下载到
        </button>
        <span aria-live="polite" title={downloadDirectory ?? '系统下载目录'}>{downloadDirectory ?? '系统下载目录'}</span>
        {downloadDirectory && <IconButton icon="close" label="使用默认下载目录" onClick={resetDirectory} disabled={choosingDirectory}/>}
      </div>}
      {newDir !== null && <form className="sb-form" onSubmit={event => {
        event.preventDefault();
        if (!newDir || ['.', '..'].includes(newDir) || newDir.includes('/')) { setError('文件夹名称无效'); return; }
        void alter({ kind: 'mkdir', path: join(loaded.current.path, newDir) }); setNewDir(null);
      }}>
        <input aria-label="新建远端文件夹名称" autoFocus value={newDir} onChange={event => setNewDir(event.target.value)}/>
        <div className="sb-form-row"><button className="btn sm" type="button" onClick={() => setNewDir(null)}>取消</button>
          <button className="btn sm primary" disabled={busy}>创建</button></div>
      </form>}
      {error && <p className="sftp-error error" role="alert">{error}</p>}
      {savedFile && <p className="sftp-error" role="status">已下载到 {savedFile}</p>}
      <div className="sftp-list" aria-busy={loading}>
        {parts.length > 0 && <button className="sftp-row sftp-open" onClick={() => change('/' + parts.slice(0, -1).join('/'))}><Icon name="folder"/><span className="sftp-name">..</span><span className="sftp-meta">上一级</span></button>}
        {fileRows.map(entry => {
          const file = join(loaded.current.path, entry.name);
          return <div className="sftp-row" key={entry.name}>
            <button className="sftp-open" onClick={() => entry.directory ? change(file) : textFile.test(entry.name) ? void view(entry) : download(file, entry.name, entry.size)}>
              <span className={`sftp-ico ${entry.directory ? 'dir' : ''}`}><Icon name={entry.directory ? 'folder' : 'file'} size={14}/></span>
              <span className="sftp-name">{entry.name}</span><span className="sftp-meta">{entry.directory ? '目录' : sizeLabel(entry.size)}</span>
            </button>
            <span className="sftp-acts">
              {!entry.directory && <IconButton icon="update" label={`下载 ${entry.name}`} onClick={() => download(file, entry.name, entry.size)}/>}
              <IconButton icon="terminal" label={`插入路径 ${entry.name}`} onClick={() => {
                pane.write("'" + file.replaceAll("'", "'\\''") + "'");
                pane.focus();
              }}/>
              <IconButton icon="copy" label={`复制路径 ${entry.name}`} onClick={() => void bridge.writeClipboard(file).catch(reason => setError(String(reason)))}/>
              <IconButton icon="trash" label={`删除 ${entry.name}`} onClick={() => setConfirm(entry)}/>
            </span>
          </div>;
        })}
        {!fileRows.length && <div className="pal-empty">{loading ? '正在读取目录…' : '当前目录为空'}</div>}
      </div>
      {transfers.length > 0 && <div className="sftp-queue">
        <div className="sftp-q-hd">传输队列（{transfers.length}）<IconButton icon="close" label="清空已完成传输"
          onClick={() => setTransfers(values => values.filter(item => item.state === 'active' || item.state === 'queued'))}/></div>
        {transfers.map(item => {
          const percent = item.state === 'done' ? 100 : item.total ? Math.round(item.transferred / item.total * 100) : 0;
          return <div className={`sftp-tx ${item.state === 'done' ? 'done' : ''}`} key={item.id}>
            <div className="sftp-tx-top"><span className="sftp-tx-name">{item.direction === 'up' ? '↑' : '↓'} {item.name}</span>
              <span className="sftp-tx-stat">{item.state === 'done' ? '已完成' : item.state === 'queued' ? '等待中' : item.state === 'failed' ? '失败' : `${percent}%${item.speed ? ` · ${sizeLabel(item.speed)}/s` : ''}`}</span></div>
            {item.error && <p className="error">{item.error}</p>}
            <div className="sftp-tx-bar"><i style={{ width: `${percent}%` }}/></div>
          </div>;
        })}
      </div>}
      <div className="sftp-drop-hint">拖入本地文件可上传到当前目录<span className="mono">SFTP</span></div>
    </>}
    {preview && open && createPortal(<section className="file-sheet" role="dialog" aria-label="远端文件预览">
      <div className="log-sheet-hd"><span className="mono" title={preview.path}>{preview.path}</span><div className="file-actions">
        <button className="btn sm primary" disabled={busy || preview.text === preview.original} onClick={() => {
          if (preview.session === session) void alter({ kind: 'save', path: preview.path, text: preview.text, original: preview.original });
        }}>保存修改</button>
        <button className="btn sm" onClick={() => {
          if (preview.session === session) download(preview.path, preview.name, 0);
        }}><Icon name="update" size={13}/>下载</button>
        <IconButton icon="close" label="关闭文件预览" onClick={() => setPreview(null)}/>
      </div></div>
      <textarea className="file-ed" spellCheck={false} aria-label={preview.name} value={preview.text} onChange={event => setPreview({ ...preview, text: event.target.value })}
        onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setPreview(null); } }}/>
      <div className="log-sheet-ft"><span role="status">{error || (preview.text === preview.original ? '已同步到远端' : '保存后将通过 SFTP 写回远端')}</span><span>UTF-8</span></div>
    </section>, document.getElementById('root')!)}
    {confirm && open && <Dialog title="删除远端文件" close={() => setConfirm(null)}><div className="dialog-body">
      <p>删除「{confirm.name}」？</p><div className="button-row"><button onClick={() => setConfirm(null)}>取消</button>
        <button className="danger" disabled={busy} onClick={() => {
          void alter({ kind: 'delete', path: join(loaded.current.path, confirm.name), directory: confirm.directory }); setConfirm(null);
        }}>删除</button></div>
    </div></Dialog>}
  </aside>;
}
