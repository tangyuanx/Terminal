import type { ReactNode } from 'react';

const shapes: Record<string, ReactNode> = {
  file: <><path d="M6 3h8l4 4v14H6zM14 3v5h4"/><path d="M9 12h6m-6 4h6"/></>,
  upload: <path d="M12 15V3m-5 5 5-5 5 5M5 16v4h14v-4"/>,
  minimize: <path d="M4 12h16"/>,
  maximize: <rect x="5" y="5" width="14" height="14"/>,
  pin: <path d="m9 3 6 0-1 6 3 3v2H7v-2l3-3-1-6m3 11v7"/>,
  terminal: <><path d="m4 6 6 6-6 6m9 0h7"/></>,
  sidebar: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></>,
  search: <><circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 4 4"/></>,
  plus: <path d="M12 5v14M5 12h14"/>,
  close: <path d="m6 6 12 12M18 6 6 18"/>,
  settings: <><path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="2.5" fill="var(--icon-bg,#182129)"/><circle cx="15" cy="17" r="2.5" fill="var(--icon-bg,#182129)"/></>,
  bolt: <path d="m13 2-9 12h7l-1 8 10-12h-7z"/>,
  folder: <path d="M3 6h7l2 2h9v11H3z"/>,
  chevron: <path d="m9 5 7 7-7 7"/>,
  down: <path d="m6 9 6 6 6-6"/>,
  up: <path d="m6 15 6-6 6 6"/>,
  'collapse-all': <path d="m7 11 5-5 5 5m-10 7 5-5 5 5"/>,
  'expand-all': <path d="m7 6 5 5 5-5m-10 7 5 5 5-5"/>,
  server: <><rect x="4" y="4" width="16" height="16" rx="3"/><path d="M4 12h16m-12-4h1m-1 8h1"/></>,
  more: <><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></>,
  one: <rect x="3" y="4" width="18" height="16" rx="2"/>,
  columns: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/></>,
  rows: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 12h18"/></>,
  four: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16M3 12h18"/></>,
  broadcast: <><circle cx="12" cy="12" r="2"/><path d="M7.8 7.8a6 6 0 0 0 0 8.4m8.4-8.4a6 6 0 0 1 0 8.4M4.9 5a10 10 0 0 0 0 14m14.2-14a10 10 0 0 1 0 14"/></>,
  refresh: <path d="M19 8a8 8 0 1 0 .5 7M19 3v5h-5"/>,
  sparkle: <path d="M12 2c0 6-4 10-10 10 6 0 10 4 10 10 0-6 4-10 10-10-6 0-10-4-10-10z"/>,
  clear: <><path d="m5 19 13-13 3 3-10 10m-7 0h16M6 6h5M8.5 3.5v5"/></>,
  link: <><path d="M14 4h6v6m0-6-9 9m8 0v7H4V5h7"/></>,
  update: <path d="M12 3v12m-5-5 5 5 5-5M5 16v4h14v-4"/>,
  edit: <><path d="m4 20 4-1L20 7l-3-3L5 16zM14 7l3 3"/></>,
  copy: <><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M15 4H4v11"/></>,
  trash: <path d="M5 6h14m-12 0 1 14h8l1-14M9 6V4h6v2"/>,
  key: <><circle cx="8" cy="9" r="4"/><path d="m11 12 8 8m-2-2 2-2m-4 0 2-2"/></>,
  alert: <><path d="m12 4 9 16H3zM12 9v5m0 3v.2"/></>,
};

export function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{shapes[name]}</svg>;
}

export function IconButton({ icon, label, onClick, pressed, disabled }: {
  icon: string; label: string; onClick: () => void; pressed?: boolean; disabled?: boolean;
}) {
  return <button type="button" className="icon-button" title={label} aria-label={label} aria-pressed={pressed} disabled={disabled} onClick={onClick}><Icon name={icon}/></button>;
}
