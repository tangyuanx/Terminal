import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { DragEvent } from 'react';
import type { IMarker } from '@xterm/xterm';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import '@xterm/xterm/css/xterm.css';
import { captureCommand, CommandHistory, readCommands, resultLabel, type CommandBlock, type RecordedCommand } from './CommandHistory';
import type { Bridge } from './bridge';
import { Icon, IconButton } from './icons';
import type { Pane } from './panes';

type PaneProps = {
  pane: Pane; index: number; visible: boolean; active: boolean; inputBlocked: boolean; fontSize: number;
  adjustFont: (step: number) => void;
  bridge: Bridge; theme: 'light' | 'dark'; multi: boolean; zoomed: boolean; broadcast: boolean;
  zoom: () => void; close: () => void; dragStart: (event: DragEvent) => void;
  dropLabel?: string;
  dropZone?: 'top' | 'bottom' | 'left' | 'right' | 'center';
  dragOver: (event: DragEvent) => void; dragLeave: (event: DragEvent) => void; onDrop: (event: DragEvent) => void; select: () => void; quick: () => void; direct: () => void;
  send: (text: string, broadcast: boolean, binary?: boolean) => void;
  reconnect: () => void;
  notify: (message: string) => void;
  addHighlight: (value: string) => void;
  locatePath: (value: string) => void;
  openLog: () => void;
};

const wheelPixelsPerStep = 50;
const wheelGestureTimeout = 250;

const terminalFont = '"Cascadia Mono", "Cascadia Code", "JetBrains Mono", "SF Mono", Menlo, Consolas, "PingFang SC", monospace';
const terminalLineHeight = 1.38;

function fitTerminal(term: Terminal, fit: FitAddon, content: HTMLElement) {
  const box = content.getBoundingClientRect();
  if (!box.width || !box.height) return false;
  const size = fit.proposeDimensions();
  const row = content.querySelector('.xterm-rows > div');
  const rowHeight = row?.getBoundingClientRect().height;
  if (!size || !rowHeight) return false;
  // xterm rounds the screen to CSS pixels before distributing its height
  // across rows. Recover the cell's device-pixel height from a live row.
  const dpr = window.devicePixelRatio;
  const cellHeight = Math.round(rowHeight * dpr) / dpr || rowHeight;
  const rows = Math.max(1, Math.floor((box.height - 4) / cellHeight));
  if (term.cols !== size.cols || term.rows !== rows) term.resize(size.cols, rows);
  return true;
}

// Runs only inside Tauri's isolated hidden startup mode.
export function verifyHiddenTerminal() {
  const shell = document.createElement('div');
  shell.className = 'term';
  shell.style.cssText = 'position:absolute; width:601px; height:307px; visibility:hidden';
  const host = document.createElement('div');
  host.className = 'terminal-host';
  const content = document.createElement('div');
  content.className = 'terminal-content';
  host.append(content);
  shell.append(host);
  document.body.append(shell);
  const terminal = new Terminal({ fontFamily: terminalFont, lineHeight: terminalLineHeight });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  try {
    terminal.open(content);
    for (const size of [10, 13, 24]) {
      terminal.options.fontSize = size;
      if (!fitTerminal(terminal, fit, content)) throw new Error(`后台终端无法测量字号 ${size}`);
      const screen = content.querySelector('.xterm-screen')!.getBoundingClientRect();
      const viewport = content.querySelector('.xterm-viewport')!.getBoundingClientRect();
      const row = content.querySelector('.xterm-rows > div:last-child')!.getBoundingClientRect();
      const space = viewport.bottom - row.bottom;
      if (!row.height || row.bottom > screen.bottom + 1 / 64 || space < 0 || space >= row.height + 5) {
        throw new Error(`后台终端字号 ${size} 行框越界: ${row.bottom}/${screen.bottom}/${viewport.bottom}`);
      }
    }
  } finally {
    terminal.dispose();
    shell.remove();
  }
}

export function TerminalPane(props: PaneProps) {
  const { pane, index, visible, active, inputBlocked, fontSize, bridge } = props;
  const state = useSyncExternalStore(pane.subscribe, pane.snapshot);
  const terminalHost = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const secretInput = useRef<HTMLInputElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const pasteRef = useRef<(() => void) | null>(null);
  const pasteContext = useRef(0);
  const fitRef = useRef<(() => void) | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const callbacks = useRef(props);
  callbacks.current = props;
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [found, setFound] = useState(true);
  const [matches, setMatches] = useState({ resultIndex: -1, resultCount: 0 });
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const alertsOnly = Boolean(state.filter);
  const setAlertsOnly = (enabled: boolean) => pane.setFilter(enabled);
  const [review, setReview] = useState<{ text: string; line: number; level: 'e' | 'w' }[]>([]);
  const [bufferSize, setBufferSize] = useState(1);
  const [bookmarks, setBookmarks] = useState<IMarker[]>([]);
  const [history, setHistory] = useState<number | null>(null);
  const [records, setRecords] = useState<RecordedCommand[]>([]);
  const [viewport, setViewport] = useState(0);
  const commandBlocks = useRef<CommandBlock[]>([]);
  const [menu, setMenu] = useState<{ x: number; y: number; selection: string } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [alternate, setAlternate] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const credential = active && visible ? state.secretRequest : undefined;
  const [reviewIndex, setReviewIndex] = useState(0);
  const reviewResults = review.filter(item => {
    if (!query) return true;
    try {
      return regex ? new RegExp(query, caseSensitive ? '' : 'i').test(item.text)
        : caseSensitive ? item.text.includes(query) : item.text.toLowerCase().includes(query.toLowerCase());
    } catch { return false; }
  });
  const reviewRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    reviewRef.current?.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest' });
  }, [reviewIndex]);
  const hasTerminal = Boolean(state.target);

  useEffect(() => {
    const host = terminalHost.current;
    if (!hasTerminal || !host) return;
    const content = host.querySelector<HTMLElement>('.terminal-content')!;
    const term = new Terminal({
      fontFamily: terminalFont,
      allowProposedApi: true, fontSize: callbacks.current.fontSize, lineHeight: terminalLineHeight, cursorStyle: 'block', cursorBlink: true,
      macOptionIsMeta: true, scrollback: 7000, drawBoldTextInBrightColors: false,
      theme: palette(callbacks.current.theme),
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    term.open(content);
    let wheelRemainder = 0;
    let wheelMode = -1;
    let lastWheelTime = 0;
    const resetWheel = () => { wheelRemainder = 0; };
    const releaseControl = (event: KeyboardEvent) => { if (event.key === 'Control') resetWheel(); };
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey) { resetWheel(); return; }
      // Capture before xterm's history, alternate-screen and mouse-reporting handlers.
      event.preventDefault();
      event.stopPropagation();
      const mode = event.deltaMode;
      const delta = event.deltaY;
      if (!delta) return;
      if (mode !== wheelMode || event.timeStamp - lastWheelTime > wheelGestureTimeout
        || (wheelRemainder && Math.sign(delta) !== Math.sign(wheelRemainder))) resetWheel();
      wheelMode = mode;
      lastWheelTime = event.timeStamp;
      const threshold = mode === WheelEvent.DOM_DELTA_PIXEL ? wheelPixelsPerStep : 1;
      wheelRemainder += delta;
      if (Math.abs(wheelRemainder) < threshold) return;
      // A discrete wheel notch can report many pixels or lines. Count it once.
      wheelRemainder = Math.abs(delta) >= threshold ? 0 : wheelRemainder % threshold;
      callbacks.current.adjustFont(-Math.sign(delta));
    };
    host.addEventListener('wheel', wheel, { capture: true, passive: false });
    host.addEventListener('pointerleave', resetWheel);
    window.addEventListener('keyup', releaseControl);
    window.addEventListener('blur', resetWheel);
    const cwd = term.parser.registerOscHandler(7, value => {
      try {
        const address = new URL(value);
        if (address.protocol === 'file:' && address.pathname.startsWith('/')) pane.workingDirectory(decodeURIComponent(address.pathname));
      } catch { /* Invalid OSC 7 parameter. */ }
      return false;
    });
    const integration = term.parser.registerOscHandler(133, value => {
      captureCommand(term, commandBlocks.current, value);
      return false;
    });
    const detachLog = pane.readTranscript(() => {
      const buffer = term.buffer.normal;
      const lines: string[] = [];
      for (let i = 0; i < buffer.length; i++) {
        const line = buffer.getLine(i);
        if (line?.isWrapped && lines.length) lines[lines.length - 1] += line.translateToString(true);
        else lines.push(line?.translateToString(true) ?? '');
      }
      return lines.join('\n').trimEnd();
    });
    const linkProvider = term.registerLinkProvider({
      provideLinks(row, callback) {
        const line = term.buffer.active.getLine(row - 1);
        const links = [];
        if (line) {
          // Map string offsets to terminal columns, including wide Unicode cells.
          let logical = '';
          const columns: number[] = [];
          for (let column = 0; column < line.length; column++) {
            const cell = line.getCell(column);
            if (!cell || cell.getWidth() === 0) continue;
            const chars = cell.getChars() || ' ';
            for (let i = 0; i < chars.length; i++) columns.push(column + 1);
            logical += chars;
          }
          for (const match of logical.matchAll(/https?:\/\/[^\s<>"']+|(?<![\w:/])\/(?:[^\s<>"':/]+\/)*[^\s<>"':/]+\/?/g)) {
            const text = match[0].replace(/[.,;)]+$/, '');
            if (!text) continue;
            links.push({ text, range: {
              start: { x: columns[match.index], y: row }, end: { x: columns[match.index + text.length - 1], y: row },
            }, activate(event: MouseEvent) {
              if (!(event.ctrlKey || event.metaKey)) return;
              if (text.startsWith('/')) callbacks.current.locatePath(text);
              else void bridge.openTerminalUrl(text).catch(error => pane.warn(String(error)));
            } });
          }
        }
        callback(links);
      },
    });
    let scan = 0;
    let errors = 0;
    const updateReview = () => {
      if (scan) return;
      scan = window.setTimeout(() => {
        scan = 0;
        const activeBuffer = term.buffer.active;
        setAlternate(activeBuffer.type !== 'normal');
        if (activeBuffer.type !== 'normal') return;
        setRecords(readCommands(term, commandBlocks.current));
        const items = [];
        for (let line = 0; line < activeBuffer.length; line++) {
          const text = activeBuffer.getLine(line)?.translateToString(true) ?? '';
          if (/\b(?:error|fatal|fail|exception)\b/i.test(text)) items.push({ text, line, level: 'e' as const });
          else if (/\bwarn(?:ing)?\b/i.test(text)) items.push({ text, line, level: 'w' as const });
        }
        const newErrors = items.filter(item => item.level === 'e').length;
        if (newErrors > errors && !callbacks.current.visible) pane.markUnread(true);
        errors = newErrors;
        pane.recordAlerts(newErrors, items.length - newErrors);
        setReview(items);
        setBufferSize(activeBuffer.length);
      }, 120);
    };
    const changeBuffer = term.buffer.onBufferChange(buffer => setAlternate(buffer.type !== 'normal'));
    const searchResult = search.onDidChangeResults(setMatches);
    const scroll = term.onScroll(() => {
      const buffer = term.buffer.active;
      setViewport(buffer.viewportY);
      setAtBottom(buffer.type !== 'normal' || buffer.viewportY >= buffer.baseY);
    });
    terminalRef.current = term;
    searchRef.current = search;
    let frame = 0;
    const fitPane = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      if (!callbacks.current.visible || !fitTerminal(term, fit, content)) return;
      pane.resize({ cols: term.cols, rows: term.rows });
      term.refresh(0, term.rows - 1);
    };
    const scheduleFit = () => {
      if (!frame) frame = requestAnimationFrame(fitPane);
    };
    fitRef.current = fitPane;
    const observer = new ResizeObserver(scheduleFit);
    observer.observe(content);
    window.addEventListener('resize', scheduleFit);
    let pendingWrites = 0;
    const detach = pane.attach((bytes, reset) => {
      if (!reset && !bytes.length) return;
      pendingWrites += 1;
      term.write(bytes, () => {
        // Reset in queue order so output from the previous session cannot reappear.
        if (reset) {
          term.reset(); term.clear(); setBookmarks([]); setHistory(null); setRecords([]);
          commandBlocks.current = []; errors = 0;
        }
        updateReview();
        pendingWrites -= 1;
      });
    }, () => {
      const { active, visible, inputBlocked } = callbacks.current;
      if (active && visible && !inputBlocked && document.hasFocus()) term.focus();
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
    const invalidatePaste = () => { pasteContext.current += 1; };
    const textarea = term.textarea!;
    textarea.addEventListener('blur', invalidatePaste);
    window.addEventListener('blur', invalidatePaste);
    const paste = () => {
      const context = pasteContext.current;
      // The archive ID follows the connection attempt, including local shells.
      const connection = pane.archiveId();
      const stillTargeted = () => {
        const { active, visible, inputBlocked } = callbacks.current;
        return terminalRef.current === term && pasteContext.current === context
          && document.hasFocus() && document.activeElement === textarea
          && active && visible && !inputBlocked && pane.archiveId() === connection;
      };
      if (!connection || !stillTargeted()) return;
      void bridge.readClipboard().then(text => {
        if (text && stillTargeted()) { markInput(); term.paste(text); }
      }).catch(error => { if (stillTargeted()) pane.warn(String(error)); });
    };
    pasteRef.current = paste;
    term.attachCustomKeyEventHandler(event => {
      if (event.type !== 'keydown') return true;
      const modified = event.ctrlKey || event.metaKey;
      if (modified && event.shiftKey && event.code === 'KeyC') { event.preventDefault(); copy(); return false; }
      if (modified && (event.shiftKey || event.metaKey) && event.code === 'KeyV') { event.preventDefault(); paste(); return false; }
      if (event.metaKey && event.code === 'KeyC') { event.preventDefault(); copy(); return false; }
      if (modified && event.code === 'KeyF') {
        event.preventDefault();
        setSearchOpen(true);
        requestAnimationFrame(() => searchInput.current?.focus());
        return false;
      }
      if (event.key === 'Enter' && ['closed', 'error'].includes(pane.snapshot().status)) {
        callbacks.current.reconnect();
        return false;
      }
      return true;
    });
    const onMenu = (event: MouseEvent) => {
      event.preventDefault();
      callbacks.current.select();
      setMenu({ x: event.clientX, y: event.clientY, selection: term.getSelection() });
    };
    host.addEventListener('contextmenu', onMenu);
    return () => {
      host.removeEventListener('wheel', wheel, true);
      host.removeEventListener('pointerleave', resetWheel);
      window.removeEventListener('keyup', releaseControl);
      window.removeEventListener('blur', resetWheel);
      window.removeEventListener('blur', invalidatePaste);
      textarea.removeEventListener('blur', invalidatePaste);
      host.removeEventListener('contextmenu', onMenu);
      for (const name of ['keydown', 'input', 'compositionend', 'paste']) host.removeEventListener(name, markInput, true);
      observer.disconnect();
      window.removeEventListener('resize', scheduleFit);
      cancelAnimationFrame(frame);
      detach();
      onData.dispose();
      binary.dispose();
      scroll.dispose();
      changeBuffer.dispose();
      detachLog();
      linkProvider.dispose();
      window.clearTimeout(scan);
      searchResult.dispose();
      cwd.dispose();
      integration.dispose();
      commandBlocks.current = [];
      host.removeEventListener('mousedown', beginSelection);
      document.removeEventListener('mouseup', endSelection);
      terminalRef.current = null;
      pasteRef.current = null;
      searchRef.current = null;
      fitRef.current = null;
      term.dispose();
    };
  // Terminal ownership follows the pane and survives all layout changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane, bridge, hasTerminal]);

  useLayoutEffect(() => {
    if (!active || !visible || inputBlocked) {
      pasteContext.current += 1;
      setMenu(null);
    }
  }, [active, visible, inputBlocked]);

  useEffect(() => {
    const popup = menuRef.current;
    if (!menu || !popup) return;
    const dismissOutside = (event: PointerEvent) => {
      if (!event.composedPath().includes(popup)) setMenu(null);
    };
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (popup.contains(document.activeElement)) pane.focus();
      setMenu(null);
    };
    document.addEventListener('pointerdown', dismissOutside, true);
    document.addEventListener('keydown', dismissOnEscape, true);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true);
      document.removeEventListener('keydown', dismissOnEscape, true);
    };
  }, [menu, pane]);

  useEffect(() => {
    const term = terminalRef.current;
    if (!term || !visible) return;
    pane.markUnread(false);
    term.options.fontSize = fontSize;
    term.options.theme = palette(props.theme);
    fitRef.current?.();
  }, [pane, visible, fontSize, props.theme]);

  useEffect(() => {
    if (active && visible && !callbacks.current.inputBlocked && state.status === 'connected' && !searchOpen && !state.hostKey) {
      const focused = document.activeElement;
      if (focused === document.body || focused instanceof HTMLElement && focused.matches('.xterm-helper-textarea')) {
        terminalRef.current?.focus();
      }
    }
  }, [active, visible, state.status, state.hostKey, searchOpen]);

  const search = (text: string, previous = false) => {
    setReviewIndex(0);
    if (alertsOnly) return;
    const options = { caseSensitive, regex, decorations: {
      matchBackground: '#584e34', matchBorder: '#b38a4d', matchOverviewRuler: '#b38a4d',
      activeMatchBackground: '#2d685d', activeMatchBorder: '#77dfb7', activeMatchColorOverviewRuler: '#77dfb7',
    } };
    if (!text) { searchRef.current?.clearDecorations(); setFound(true); setMatches({ resultIndex: -1, resultCount: 0 }); return; }
    if (regex) { try { new RegExp(text); } catch { setFound(false); return; } }
    const match = previous ? searchRef.current?.findPrevious(text, options) : searchRef.current?.findNext(text, options);
    setFound(Boolean(match));
  };

  useEffect(() => { if (searchOpen) search(query); }, [caseSensitive, regex, searchOpen, alertsOnly]);

  const copy = (text: string) => void bridge.writeClipboard(text).catch(error => pane.warn(String(error)));
  const anchored = !atBottom ? records.find(block => block.line < viewport && block.end > viewport) : undefined;
  const getBlock = () => anchored ?? records.at(-1);
  const closeHistory = () => {
    setHistory(null);
    terminalRef.current?.focus();
  };
  const moveSearch = (backward = false) => {
    if (alertsOnly) setReviewIndex(index => (index + (backward ? -1 : 1) + reviewResults.length) % (reviewResults.length || 1));
    else search(query, backward);
  };
  const toggleSearch = () => {
    if (searchOpen) { searchRef.current?.clearDecorations(); terminalRef.current?.focus(); }
    else requestAnimationFrame(() => searchInput.current?.focus());
    setSearchOpen(!searchOpen);
  };

  return <section className={`pane terminal-pane ${index === 0 ? 'tri-first' : ''} ${active ? 'active' : ''}`} hidden={!visible} data-pane-id={pane.id} aria-label={`窗格 ${index + 1}`}
    onPointerDown={props.select} onFocusCapture={props.select} onDragOver={props.dragOver} onDragLeave={props.dragLeave} onDrop={props.onDrop}>
    {props.multi && <header className="ph" draggable onDragStart={props.dragStart}>
      <span className={`ph-dot ${state.status === 'connected' ? '' : 'off'}`}/>
      <span className="ph-name">{state.target?.connection.name || '空窗格'}</span>
      {state.target && <span className="ph-addr">{state.target.connection.username}@{state.target.connection.host}:{state.target.connection.port}</span>}
      {props.broadcast && <span className="ph-bc">广播</span>}
      {props.zoomed && <span className="ph-zoom">已放大</span>}
      <div className="ph-acts">
        <IconButton icon="maximize" label={props.zoomed ? '还原分屏' : '放大窗格'} onClick={props.zoom}/>
        <IconButton icon="close" label="关闭窗格" onClick={props.close}/>
      </div>
    </header>}
    {active && state.passwordOffers?.map(offer => <div key={offer.reference} className="password-update">
      <span role="status">已使用新密码连接{offer.jump ? '跳板主机' : ''}「{offer.name}」，是否更新已保存密码？</span>
      <div className="password-update-actions">
        <button type="button" className="btn sm primary" onClick={() => void pane.answerPasswordUpdate(offer, true, props.notify)}>更新密码</button>
        <button type="button" className="btn sm" onClick={() => void pane.answerPasswordUpdate(offer, false, props.notify)}>暂不</button>
        <IconButton icon="close" label="关闭密码更新提示" onClick={() => void pane.answerPasswordUpdate(offer, false, props.notify)}/>
      </div>
    </div>)}
    <div className="term">
      {!alternate && !alertsOnly && history !== null && records.length > 0 &&
        <CommandHistory blocks={records} initial={history} copy={copy} close={closeHistory}/>}
      {!alternate && !alertsOnly && history === null && anchored && <div className="command-block-anchor" aria-label="吸顶命令">
        <code>{anchored.command}</code><span className="command-result">{resultLabel(anchored)}</span>
        <IconButton icon="rows" label="查看命令块" onClick={() => setHistory(anchored.id)}/>
      </div>}
      {hasTerminal && <div ref={terminalHost} className="terminal-host"><div className="terminal-content"/></div>}
      {hasTerminal && !atBottom && <button className="jump-bottom show" onClick={() => terminalRef.current?.scrollToBottom()}>↓ 跟随尾部</button>}
      {!alternate && alertsOnly && <div className={`alert-review ${searchOpen ? 'with-find' : ''}`} ref={reviewRef} aria-label="警告与错误">
        {reviewResults.map((entry, index) => <button type="button" aria-current={index === reviewIndex} className={`review-${entry.level}`} key={entry.line}
          onDoubleClick={() => { setAlertsOnly(false); terminalRef.current?.scrollToLine(entry.line); }}>{entry.text}</button>)}
        {!reviewResults.length && <p className="pal-empty">没有匹配的警告或错误</p>}
      </div>}
      {!alternate && !alertsOnly && (review.length > 0 || bookmarks.length > 0) && <div className="marks" aria-label="终端标记">
        {review.map(entry => <button key={entry.line} className={`tick ${entry.level}`} type="button" aria-label={`跳转到 ${entry.text}`}
          style={{ top: `${100 * entry.line / bufferSize}%` }} onClick={() => terminalRef.current?.scrollToLine(entry.line)}/>)}
        {bookmarks.filter(marker => !marker.isDisposed).map(marker => <button key={marker.id} className="tick bm" type="button" aria-label="跳转到书签" style={{ top: `${100 * marker.line / bufferSize}%` }}
          onClick={() => terminalRef.current?.scrollToLine(marker.line)}/>)}
      </div>}
      {searchOpen && !alternate && <div className="find">
        <Icon name="search" size={14}/>
        <input ref={searchInput} aria-label="终端搜索内容" value={query} placeholder="查找终端输出" onChange={event => { setQuery(event.target.value); search(event.target.value); }}
          onKeyDown={event => { if (event.key === 'Enter') moveSearch(event.shiftKey); if (event.key === 'Escape') toggleSearch(); }}/>
        <span className="find-n" role="status">{alertsOnly ? reviewResults.length ? `${reviewIndex + 1}/${reviewResults.length}` : '无匹配' : query ? found ? `${matches.resultIndex + 1}/${matches.resultCount}` : '无匹配' : ''}</span>
        <button className={`ib ${caseSensitive ? 'on' : ''}`} aria-label="区分大小写" aria-pressed={caseSensitive} onClick={() => setCaseSensitive(!caseSensitive)}>Aa</button>
        <button className={`ib ${regex ? 'on' : ''}`} aria-label="使用正则表达式" aria-pressed={regex} onClick={() => setRegex(!regex)}>.*</button>
        <button className={`ib ${alertsOnly ? 'on' : ''}`} aria-label="只看告警" aria-pressed={alertsOnly}
          onClick={() => { searchRef.current?.clearDecorations(); setAlertsOnly(!alertsOnly); }}>!</button>
        <span className="vsep"/>
        <IconButton icon="up" label="上一个匹配" onClick={() => moveSearch(true)}/>
        <IconButton icon="down" label="下一个匹配" onClick={() => moveSearch()}/>
        <IconButton icon="close" label="关闭搜索" onClick={toggleSearch}/>
      </div>}
      {state.hostKey && <div className="inline-panel"><div className="auth-card">
        <strong>确认 SSH 主机指纹</strong>
        <p>首次连接 {state.hostKey.host}。请与服务器管理员提供的指纹核对。</p>
        <code className="mono">{state.hostKey.algorithm} · {state.hostKey.fingerprint}</code>
        <div className="auth-row"><button className="btn sm" onClick={() => void pane.answer(false)}>拒绝连接</button><button className="btn sm primary" onClick={() => void pane.answer(true)}>信任并连接</button></div>
      </div></div>}
      {credential && <div className="inline-panel"><form className="auth-card" key={credential.request}
        onSubmit={event => {
          event.preventDefault();
          if (!secretInput.current) return;
          const value = secretInput.current.value;
          secretInput.current.value = '';
          void pane.submitSecret(value);
        }}>
        <strong>{!credential.key ? '输入 SSH 密码' : '输入私钥口令'}</strong>
        <p className="mono">{credential.username}@{credential.host}</p>
        <div className="auth-row"><input type="password" aria-label={!credential.key ? '密码' : '私钥口令'}
          ref={secretInput} autoFocus autoComplete="off" required={!credential.key}/>
          <button type="submit" className="btn sm primary">连接</button><button className="btn sm" type="button" onClick={() => pane.cancelSecret()}>取消</button></div>
      </form></div>}
      {!hasTerminal && !credential && <div className="empty-pane">
        <Icon name="terminal" size={28}/><h2>连接到 SSH 主机</h2>
        <div className="empty-actions"><button className="btn primary" onClick={props.quick}>快捷连接</button>
          <button className="btn" onClick={props.direct}>临时直连</button></div>
      </div>}
      {props.dropZone && <div className={`drop-box drop-${props.dropZone}`}><span className="drop-badge">{props.dropLabel || {
        left: '向左分屏', right: '向右分屏', top: '向上分屏', bottom: '向下分屏', center: '在当前窗格打开',
      }[props.dropZone]}</span></div>}
    </div>
    {menu && <div ref={menuRef} className="fly terminal-context" style={{ left: Math.min(menu.x, window.innerWidth - 258), top: Math.min(menu.y, window.innerHeight - 260) }}>
      {[
        ['copy', '复制', () => void bridge.writeClipboard(menu.selection).catch(error => pane.warn(String(error)))],
        ['terminal', '粘贴', () => pasteRef.current?.()],
        ['sparkle', '添加为高亮规则', () => props.addHighlight(menu.selection.trim())],
        ['pin', '标记当前行', () => {
          const buffer = terminalRef.current?.buffer.active;
          if (buffer?.type === 'normal') {
            const line = buffer.baseY + buffer.cursorY;
            const existing = bookmarks.find(marker => marker.line === line && !marker.isDisposed);
            if (existing) { existing.dispose(); setBookmarks(values => values.filter(value => value !== existing)); }
            else {
              const marker = terminalRef.current?.registerMarker(0);
              if (marker) setBookmarks(values => [...values.filter(value => !value.isDisposed), marker]);
            }
          }
        }],
        ...(getBlock() ? [
          ['copy', '复制命令', () => copy(getBlock()?.command ?? '')],
          ['copy', '复制输出', () => copy(getBlock()?.output ?? '')],
          ['terminal', '查看命令块', () => setHistory(getBlock()?.id ?? null), false],
        ] : []),
        ['folder', '查看会话日志', props.openLog, false],
        ['search', '查找', toggleSearch, false],
        ['alert', alertsOnly ? '显示全部输出' : '只看告警', () => setAlertsOnly(!alertsOnly)],
        ['clear', '清空终端', () => { terminalRef.current?.clear(); setRecords([]); setHistory(null); commandBlocks.current = []; setReview([]); setBookmarks([]); pane.recordAlerts(0, 0); }],
      ].map(([icon, title, run, keepFocus = true], index) => <button disabled={(index === 0 || index === 2) && !menu.selection.trim()} key={title as string}
        type="button" className="mi" onMouseDown={event => {
          if (keepFocus && event.button === 0) event.preventDefault();
        }} onClick={() => {
          setMenu(null);
          if (keepFocus) pane.focus();
          (run as () => void)();
        }}><Icon name={icon as string}/>{title as string}</button>)}
    </div>}
    {state.message && <div className={`pane-message ${state.status === 'error' ? 'error' : ''}`} role="status"><Icon name="alert"/><span>{state.message}</span>
      {['error', 'closed'].includes(state.status) && <button className="btn sm" onClick={props.reconnect}>重新连接 <kbd>Enter</kbd></button>}</div>}
  </section>;
}

function palette(theme: 'light' | 'dark') {
  const light = theme === 'light';
  return {
    background: light ? '#fbfbfc' : '#17171a', foreground: light ? '#1d1d21' : '#dadade',
    cursor: light ? '#3a3f48' : '#c9ccd3', cursorAccent: light ? '#fbfbfc' : '#17171a',
    selectionBackground: light ? '#b9d8f2' : '#345168', black: light ? '#1d1d21' : '#202023',
    brightBlack: light ? '#5d5d65' : '#85858d', red: light ? '#c03a3a' : '#e58a8a',
    green: light ? '#16794f' : '#7fc4a4', yellow: light ? '#986100' : '#dfb873',
    blue: light ? '#2f6aa3' : '#80b5e0', magenta: light ? '#8949a0' : '#cf9fe1',
    cyan: light ? '#006b78' : '#86ccdc', white: light ? '#484850' : '#dadade',
  };
}
