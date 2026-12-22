import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Dialog } from './Forms';
import type { Pane, Tab } from './panes';

type Hit = { ticket: string; x: number; y: number; app: string; pid: number };
type Offer = { hit: Hit; pane: Pane; instance: string; label: string };

function targetAt(hit: Hit, tabs: Tab[]): Omit<Offer, 'hit'> | undefined {
  // The webview fills the native client area. Rust converts the physical
  // screen coordinates to physical coordinates within that client area.
  const scale = window.devicePixelRatio;
  if (!Number.isFinite(scale) || scale <= 0) return;
  const element = document.elementFromPoint(hit.x / scale, hit.y / scale);
  const terminal = element?.closest('.xterm');
  const paneId = terminal?.closest<HTMLElement>('.terminal-pane:not([hidden])')?.dataset.paneId;
  if (!paneId) return;
  const tabIndex = tabs.findIndex(tab => tab.panes.some(pane => pane.id === paneId));
  const paneIndex = tabs[tabIndex]?.panes.findIndex(pane => pane.id === paneId);
  if (paneIndex === undefined || paneIndex < 0) return;
  const tab = tabs[tabIndex];
  const pane = tab.panes[paneIndex];
  const instance = pane.deliveryInstance();
  if (!instance) return;
  const name = pane.snapshot().target?.connection.name || '终端';
  const label = [String(tabIndex + 1) + '. ' + tab.title, '窗格 ' + (paneIndex + 1), name].join(' · ');
  return { pane, instance, label };
}

export function DeliveryAuthorization({ tabs }: { tabs: Tab[] }) {
  const [offer, setOffer] = useState<Offer>();
  const tabsRef = useRef(tabs);
  const rejectButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { tabsRef.current = tabs; }, [tabs]);

  useEffect(() => {
    let disposed = false;
    let ticket: string | undefined;
    const end = listen<string>('tools-delivery-end', event => {
      if (ticket === event.payload) {
        ticket = undefined;
        setOffer(undefined);
      }
    });
    // Register dismissal before accepting offers.
    const hit = end.then(() => listen<Hit>('tools-delivery-hit', event => {
      if (disposed) return;
      const request = event.payload;
      ticket = request.ticket;
      const target = targetAt(request, tabsRef.current);
      if (!target) {
        void answer(request.ticket, false);
        return;
      }
      void invoke<boolean>('tools_delivery_capture', {
        ticket: request.ticket,
        instance: target.instance,
        label: target.label,
      }).then(captured => {
        if (disposed || ticket !== request.ticket) return;
        if (!captured || target.pane.deliveryInstance() !== target.instance) {
          void answer(request.ticket, false);
          return;
        }
        setOffer({ hit: request, ...target });
      }).catch(() => void answer(request.ticket, false));
    }));
    // Browser development and mock tests need not expose Tauri events.
    void hit.catch(() => {});
    return () => {
      disposed = true;
      if (ticket) void answer(ticket, false);
      void end.then(stop => stop(), () => {});
      void hit.then(stop => stop(), () => {});
    };
  }, []);

  if (!offer) return null;
  const finish = (approved: boolean) => {
    setOffer(undefined);
    void answer(offer.hit.ticket, approved && offer.pane.deliveryInstance() === offer.instance);
  };
  return <Dialog title="允许三级包后台投递" close={() => finish(false)} initialFocus={rejectButton}>
    <div className="dialog-body">
      <p>目标连接 <strong>{offer.label}</strong></p>
      <p className="mono">{offer.hit.app}（PID {offer.hit.pid}）</p>
      <p>允许此进程向这个连接输入内容，包括切换页签或其他应用之后。断开或重新连接会取消该授权。</p>
      <div className="button-row">
        <button type="button" ref={rejectButton} onClick={() => finish(false)}>拒绝</button>
        <button type="button" className="primary" onClick={() => finish(true)}>允许此连接</button>
      </div>
    </div>
  </Dialog>;
}

function answer(ticket: string, approved: boolean) {
  return invoke('tools_delivery_answer', { ticket, approved }).catch(() => {});
}

export function revokeToolsDelivery(instance: string) {
  return invoke<boolean>('tools_delivery_revoke', { instance });
}
