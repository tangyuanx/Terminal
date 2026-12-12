import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import type { Bridge } from './bridge';
import { Icon, IconButton } from './icons';
import type { Pane } from './panes';
import type { Target } from './types';

type PaneProps = {
  pane: Pane; index: number; visible: boolean; active: boolean; fontSize: number;
  bridge: Bridge; clone?: Target; select: () => void; quick: () => void; direct: () => void;
  send: (text: string, broadcast: boolean, binary?: boolean) => void;
  reconnect: () => void;
};

export function TerminalPane(props: PaneProps) {
  const { pane, index, visible, active, fontSize, bridge } = props;
  const state = useSyncExternalStore(pane.subscribe, pane.snapshot);
  const terminalHost = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitRef = useRef<(() => void) | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const callbacks = useRef(props);
  callbacks.current = props;
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [found, setFound] = useState(true);
  const hasTerminal = Boolean(state.target);

  useEffect(() => {
    const host = terminalHost.current;
    if (!hasTerminal || !host) return;
    const term = new Terminal({
      fontFamily: '"Cascadia Mono", "SFMono-Regular", Consolas, "Liberation Mono", monospace',
      allowProposedApi: true, fontSize: callbacks.current.fontSize, lineHeight: 1.34, cursorStyle: 'block', cursorBlink: true,
      macOptionIsMeta: true, scrollback: 7000, drawBoldTextInBrightColors: false,
      theme: {
        background: '#10161c', foreground: '#c7d1d9', cursor: '#77dfb7', cursorAccent: '#10161c',
        selectionBackground: '#32515b', black: '#1b222b', brightBlack: '#6d828f', red: '#f78489',
        green: '#78dab0', yellow: '#edb675', blue: '#8baefa', magenta: '#c7a2df', cyan: '#86ccdc', white: '#d6dfe6',
      },
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    term.open(host);
    let webgl: WebglAddon | undefined;
    if (visible) {
      try {
        // Keep the last frame available when an unfocused pane is recomposited.
        webgl = new WebglAddon(true);
        webgl.onContextLoss(() => { webgl?.dispose(); webgl = undefined; });
        term.loadAddon(webgl);
      } catch { webgl?.dispose(); webgl = undefined; }
    }
    terminalRef.current = term;
    searchRef.current = search;
    let paint = 0;
    const fitPane = () => {
      if (!callbacks.current.visible || !host.clientWidth || !host.clientHeight) return;
      fit.fit();
      pane.resize({ cols: term.cols, rows: term.rows });
      cancelAnimationFrame(paint);
      paint = requestAnimationFrame(() => term.refresh(0, term.rows - 1));
    };
    fitRef.current = fitPane;
    const observer = new ResizeObserver(fitPane);
    observer.observe(host);
    fitPane();
    let pendingWrites = 0;
    const detach = pane.attach((bytes, reset) => {
      if (!reset && !bytes.length) return;
      pendingWrites += 1;
      term.write(bytes, () => {
        // Reset in queue order so output from the previous session cannot reappear.
        if (reset) { term.reset(); term.clear(); }
        pendingWrites -= 1;
      });
    });
    let keyInput = false;
    const markInput = () => {
      keyInput = true;
      queueMicrotask(() => { keyInput = false; });
    };
    for (const name of ['keydown', 'input', 'compositionend', 'paste']) host.addEventListener(name, markInput, true);
    const onData = term.onData(text => {
      // Queries emitted during parsing and mouse reports belong to their own host.
      const mouse = text.startsWith('\x1b[<') || text.startsWith('\x1b[M');
      callbacks.current.send(text, !mouse && (keyInput || pendingWrites === 0));
    });
    const binary = term.onBinary(text => callbacks.current.send(text, false, true));
    let selecting = false;
    const beginSelection = (event: MouseEvent) => { selecting = event.button === 0; };
    const endSelection = () => {
      if (selecting && term.hasSelection()) void bridge.writeClipboard(term.getSelection()).catch(() => undefined);
      selecting = false;
    };
    host.addEventListener('mousedown', beginSelection);
    document.addEventListener('mouseup', endSelection);
    const copy = () => {
      if (term.hasSelection()) void bridge.writeClipboard(term.getSelection()).catch(error => pane.warn(String(error)));
    };
    const paste = () => {
      void bridge.readClipboard().then(text => {
        if (text) { markInput(); term.paste(text); }
      }).catch(error => pane.warn(String(error)));
    };
    term.attachCustomKeyEventHandler(event => {
      if (event.type !== 'keydown') return true;
      const modified = event.ctrlKey || event.metaKey;
      if (modified && event.shiftKey && event.code === 'KeyC') { event.preventDefault(); copy(); return false; }
      if (modified && (event.shiftKey || event.metaKey) && event.code === 'KeyV') { event.preventDefault(); paste(); return false; }
      if (event.metaKey && event.code === 'KeyC') { event.preventDefault(); copy(); return false; }
      if (modified && event.shiftKey && event.code === 'KeyF') {
        event.preventDefault();
        setSearchOpen(true);
        requestAnimationFrame(() => searchInput.current?.focus());
        return false;
      }
      if (modified && ((event.shiftKey && /^Digit[1-4]$/.test(event.code)) || event.code === 'KeyK')) return false;
      return true;
    });
    const onMenu = (event: MouseEvent) => { event.preventDefault(); term.focus(); paste(); };
    host.addEventListener('contextmenu', onMenu);
    return () => {
      host.removeEventListener('contextmenu', onMenu);
      for (const name of ['keydown', 'input', 'compositionend', 'paste']) host.removeEventListener(name, markInput, true);
      observer.disconnect();
      cancelAnimationFrame(paint);
      detach();
      onData.dispose();
      binary.dispose();
      host.removeEventListener('mousedown', beginSelection);
      document.removeEventListener('mouseup', endSelection);
      terminalRef.current = null;
      searchRef.current = null;
      fitRef.current = null;
      term.dispose();
    };
  // Terminal ownership follows the pane and survives all layout changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane, bridge, hasTerminal]);

  useEffect(() => {
    const term = terminalRef.current;
    if (!term || !visible) return;
    term.options.fontSize = fontSize;
    fitRef.current?.();
  }, [pane, visible, fontSize]);

  useEffect(() => {
    if (active && visible && state.status === 'connected' && !searchOpen && !state.hostKey) {
      const focused = document.activeElement;
      if (focused === document.body || focused instanceof HTMLElement && focused.closest('.terminal-pane')) {
        terminalRef.current?.focus();
      }
    }
  }, [active, visible, state.status, state.hostKey, searchOpen]);

  const search = (text: string, previous = false) => {
    const options = { decorations: {
      matchBackground: '#584e34', matchBorder: '#b38a4d', matchOverviewRuler: '#b38a4d',
      activeMatchBackground: '#2d685d', activeMatchBorder: '#77dfb7', activeMatchColorOverviewRuler: '#77dfb7',
    } };
    if (!text) { searchRef.current?.clearDecorations(); setFound(true); return; }
    const match = previous ? searchRef.current?.findPrevious(text, options) : searchRef.current?.findNext(text, options);
    setFound(Boolean(match));
  };

  const toggleSearch = () => {
    if (searchOpen) { searchRef.current?.clearDecorations(); terminalRef.current?.focus(); }
    else requestAnimationFrame(() => searchInput.current?.focus());
    setSearchOpen(!searchOpen);
  };

  const status = { empty: '空窗格', connecting: '连接中', connected: '已连接', closed: '已断开', error: '连接失败' }[state.status];
  return <section className={`terminal-pane ${active ? 'active' : ''}`} hidden={!visible} aria-label={`窗格 ${index + 1}`}
    onPointerDown={props.select} onFocusCapture={props.select}>
    <header className="pane-header">
      <span className={`connection-dot ${state.status}`}/>
      <span className="pane-name">{state.target?.connection.name || '空窗格'}</span>
      {state.target && <span className="pane-address">{state.target.connection.username}@{state.target.connection.host}:{state.target.connection.port}</span>}
      <span className="pane-state">{status}</span>
      <div className="pane-actions">
        {hasTerminal && <>
          <IconButton icon="sparkle" label="窗格高亮" pressed={state.highlight} onClick={() => pane.toggleHighlight()}/>
          <IconButton icon="search" label="搜索终端" pressed={searchOpen} onClick={toggleSearch}/>
          <IconButton icon="clear" label="清空终端" onClick={() => terminalRef.current?.clear()}/>
          <IconButton icon="refresh" label="重新连接" onClick={props.reconnect}/>
          <IconButton icon="close" label="关闭窗格连接" onClick={() => { pane.clear(); setSearchOpen(false); }}/>
        </>}
      </div>
    </header>
    {hasTerminal ? <>
      <div ref={terminalHost} className="terminal-host"/>
      {searchOpen && <div className="terminal-search">
        <input ref={searchInput} aria-label="终端搜索内容" value={query} placeholder="查找终端输出" onChange={event => { setQuery(event.target.value); search(event.target.value); }}
          onKeyDown={event => { if (event.key === 'Enter') search(query, event.shiftKey); if (event.key === 'Escape') toggleSearch(); }}/>
        <IconButton icon="up" label="上一个匹配" onClick={() => search(query, true)}/>
        <IconButton icon="down" label="下一个匹配" onClick={() => search(query)}/>
        <IconButton icon="close" label="关闭搜索" onClick={toggleSearch}/>
        {!found && <span role="status">无匹配</span>}
      </div>}
      {state.hostKey && <div className="pane-overlay"><div className="host-card">
        <Icon name="key" size={21}/><strong>确认 SSH 主机指纹</strong>
        <p>首次连接 {state.hostKey.host}。请与服务器管理员提供的指纹核对。</p>
        <code>{state.hostKey.algorithm}<br/>{state.hostKey.fingerprint}</code>
        <div className="button-row"><button onClick={() => void pane.answer(false)}>拒绝连接</button><button className="primary" onClick={() => void pane.answer(true)}>信任并连接</button></div>
      </div></div>}
      {state.message && <div className={`pane-message ${state.status === 'error' ? 'error' : ''}`} role="status"><Icon name="alert"/><span>{state.message}</span></div>}
    </> : <div className="empty-pane">
      <span className="empty-glyph"><Icon name={index ? 'columns' : 'terminal'} size={29}/></span>
      <h2>连接到 SSH 主机</h2>
      <div className="empty-actions">
        <button className="primary" onClick={props.direct}><Icon name="bolt"/> 临时直连</button>
        <button onClick={props.quick}><Icon name="folder"/> 选择会话</button>
        {props.clone && <button onClick={() => pane.start(props.clone!)}><Icon name="copy"/> 克隆当前连接</button>}
      </div>
    </div>}
  </section>;
}
