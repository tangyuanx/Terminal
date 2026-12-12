import { useLayoutEffect, useRef, useState } from 'react';
import type { IMarker, Terminal } from '@xterm/xterm';
import { IconButton } from './icons';

type Position = { marker: IMarker; column: number };
export type CommandBlock = {
  prompt: Position;
  command?: Position;
  output?: Position;
  end?: Position;
  start?: number;
  elapsed?: number;
  exit?: number;
};
export type RecordedCommand = { id: number; line: number; end: number; command: string; output: string; elapsed?: number; exit?: number; running: boolean };

export function captureCommand(term: Terminal, blocks: CommandBlock[], value: string) {
  if (term.buffer.active.type !== 'normal') return;
  const [action, result] = value.split(';', 2);
  const block = blocks.at(-1);
  const position = () => {
    const marker = term.registerMarker(0);
    return marker ? { marker, column: term.buffer.active.cursorX } : undefined;
  };
  if (action === 'A') {
    if (block && !block.end) block.end = position();
    const prompt = position();
    if (prompt) blocks.push({ prompt });
    if (blocks.length > 100) {
      const old = blocks.shift()!;
      for (const item of [old.prompt, old.command, old.output, old.end]) item?.marker.dispose();
    }
  }
  if (!block || block.end) return;
  if (action === 'B' && !block.command) block.command = position();
  if (action === 'C' && block.command && !block.output) {
    block.output = position();
    block.start = performance.now();
  }
  if (action === 'D' && block.output) {
    block.end = position();
    if (block.start !== undefined) block.elapsed = performance.now() - block.start;
    if (result && /^-?\d+$/.test(result) && Number.isSafeInteger(Number(result))) block.exit = Number(result);
  }
}

export function readCommands(term: Terminal, blocks: CommandBlock[]): RecordedCommand[] {
  const buffer = term.buffer.normal;
  const read = (from: Position, end: number, endColumn: number) => {
    let result = '';
    for (let index = from.marker.line; index <= end; index++) {
      const line = buffer.getLine(index);
      if (!line) continue;
      if (index > from.marker.line && !line.isWrapped) result += '\n';
      result += line.translateToString(true, index === from.marker.line ? from.column : 0, index === end ? endColumn : undefined);
    }
    return result.trimEnd();
  };
  return blocks.flatMap(block => {
    const { prompt, command, output, end } = block;
    if (!command || !output || [prompt, command, output, end].some(position => position?.marker.isDisposed)) return [];
    const text = read(command, output.marker.line, output.column).trim();
    if (!text) return [];
    const endLine = end?.marker.line ?? buffer.baseY + buffer.cursorY;
    return [{
      id: prompt.marker.id, line: prompt.marker.line, end: endLine, command: text,
      output: read(output, endLine, end?.column ?? buffer.cursorX), elapsed: block.elapsed,
      exit: block.exit, running: !end,
    }];
  });
}

export function resultLabel(block: RecordedCommand) {
  const elapsed = block.elapsed === undefined ? '' : `${(block.elapsed / 1000).toFixed(2)}s`;
  if (block.running) return '运行中';
  return [block.exit === undefined ? '' : `退出码 ${block.exit}`, elapsed].filter(Boolean).join(' · ');
}

export function CommandHistory({ blocks, initial, copy, close }: {
  blocks: RecordedCommand[]; initial: number; copy: (text: string) => void; close: () => void;
}) {
  const [collapsed, setCollapsed] = useState<Set<number>>(new Set());
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const item = scroller.current?.querySelector(`[data-block="${initial}"]`);
    if (item instanceof HTMLElement && scroller.current) scroller.current.scrollTop = item.offsetTop;
  }, [initial]);
  const toggle = (id: number) => setCollapsed(previous => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  return <section className="command-history" aria-label="命令块" onKeyDown={event => {
    if (event.key === 'Escape') { event.stopPropagation(); close(); }
  }}>
    <header className="command-history-tools">
      <button className="btn sm" onClick={() => setCollapsed(new Set(blocks.map(block => block.id)))}>折叠全部输出</button>
      <button className="btn sm" onClick={() => setCollapsed(new Set())}>展开全部输出</button>
      <IconButton icon="close" label="返回终端" onClick={close}/>
    </header>
    <div className="command-history-scroll" ref={scroller}>
      {blocks.map(block => {
        const folded = collapsed.has(block.id);
        return <article data-block={block.id} key={block.id} className={block.exit ? 'command-error' : ''}>
          <header className="command-block-heading">
            <span className={`command-dot ${block.running ? 'running' : ''}`}/>
            <code>{block.command}</code><span className="command-result">{resultLabel(block)}</span>
            <div className="command-block-actions">
              <IconButton icon="copy" label="复制命令" onClick={() => copy(block.command)}/>
              <IconButton icon="file" label="复制输出" disabled={!block.output} onClick={() => copy(block.output)}/>
              <button className="ib" aria-expanded={!folded} aria-label={folded ? '展开输出' : '折叠输出'}
                onClick={() => toggle(block.id)}>{folded ? '+' : '−'}</button>
            </div>
          </header>
          {folded ? <button className="command-fold-note" onClick={() => toggle(block.id)}>已折叠 {block.output ? block.output.split('\n').length : 0} 行输出</button>
            : <pre>{block.output}</pre>}
        </article>;
      })}
    </div>
  </section>;
}
