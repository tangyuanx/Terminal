import { useEffect, useRef, useState } from 'react';
import { bridge } from './bridge';
import type { LocalShell, Settings } from './types';

export const minFontSize = 10;
export const maxFontSize = 24;
export const defaultFontSize = 13;
export const localShellOptions = [
  { value: 'powershell', label: 'PowerShell' },
  { value: 'wsl', label: 'WSL' },
  { value: 'gitBash', label: 'Git Bash', alias: 'Git CLI' },
] as const satisfies readonly { value: LocalShell; label: string; alias?: string }[];
const pendingFontKey = 'terminal.pendingFontSize';
const clampFontSize = (size: number) => Math.max(minFontSize, Math.min(maxFontSize, size));

export function useTerminalSettings(initial: Settings, reportError: (message: string) => void) {
  const [startupFont] = useState(() => {
    const size = Number(localStorage.getItem(pendingFontKey));
    return Number.isInteger(size) && size >= minFontSize && size <= maxFontSize ? { size } : null;
  });
  const pendingFont = useRef(startupFont);
  const fontRevision = useRef(0);
  const persisted = useRef(initial);
  const [settings, setSettings] = useState(() => ({
    ...initial, fontSize: startupFont?.size ?? clampFontSize(initial.fontSize),
  }));
  const queue = useRef(Promise.resolve());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const save = (update?: (previous: Settings) => Settings) => {
    const requestedRevision = fontRevision.current;
    const write = queue.current.then(async () => {
      const pending = pendingFont.current;
      if (!pending && !update) return;
      const previous = { ...persisted.current, fontSize: pending?.size ?? clampFontSize(persisted.current.fontSize) };
      const edited = update?.(previous) ?? previous;
      const next = {
        ...edited,
        fontSize: fontRevision.current === requestedRevision ? clampFontSize(edited.fontSize) : previous.fontSize,
      };
      await bridge.saveSettings(next);
      persisted.current = next;
      if (pending && pending === pendingFont.current) {
        pendingFont.current = null;
        localStorage.removeItem(pendingFontKey);
      }
      setSettings({ ...next, fontSize: pendingFont.current?.size ?? next.fontSize });
    });
    queue.current = write.catch(() => undefined);
    return write;
  };

  const flush = () => {
    clearTimeout(timer.current);
    return save();
  };

  const adjustFont = (step: number | 'reset') => {
    const previous = pendingFont.current?.size ?? clampFontSize(persisted.current.fontSize);
    const size = step === 'reset' ? defaultFontSize : clampFontSize(previous + step);
    if (size === previous) return;
    // Keep the latest gesture across native close or reload before the debounce fires.
    localStorage.setItem(pendingFontKey, String(size));
    pendingFont.current = { size };
    fontRevision.current += 1;
    setSettings(current => ({ ...current, fontSize: size }));
    clearTimeout(timer.current);
    timer.current = setTimeout(() => { void save().catch(error => reportError(String(error))); }, 250);
  };

  useEffect(() => {
    if (startupFont) void flush().catch(error => reportError(String(error)));
    return () => clearTimeout(timer.current);
  }, []);

  return { settings, save, adjustFont, flush };
}
