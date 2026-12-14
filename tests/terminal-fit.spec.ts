import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { fixture } from './fixture';

const prompt = 'root@page:~/git/gp$';
const output = 'long scrollback with gp\r\n'.repeat(180) + `\x1b[?12l\x1b[?25h${prompt} `;
const region = (page: Page, n: number) => page.getByRole('region', { name: `窗格 ${n}`, exact: true });
const frames = (page: Page) => page.evaluate(() =>
  new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

async function expectTail(pane: Locator, font: number, requireCursor = true) {
  const rows = pane.locator('.xterm-rows');
  await expect(rows).toHaveCSS('font-size', `${font}px`);
  await expect(rows.locator(':scope > div').last()).toContainText(prompt);
  await expect.poll(() => pane.evaluate((node, requireCursor) => {
    const screen = node.querySelector('.xterm-screen')!.getBoundingClientRect();
    const viewport = node.querySelector('.xterm-viewport')!.getBoundingClientRect();
    const rows = node.querySelector('.xterm-rows')!;
    const row = rows.lastElementChild!.getBoundingClientRect();
    const first = rows.firstElementChild!.getBoundingClientRect();
    const cursor = rows.lastElementChild!.querySelector('.xterm-cursor')?.getBoundingClientRect();
    const footer = document.querySelector<HTMLElement>('footer.status')!;
    const bottom = Math.min(screen.bottom, viewport.bottom, node.getBoundingClientRect().bottom,
      footer.hidden ? window.innerHeight : footer.getBoundingClientRect().top);
    return {
      row: row.height > 0 && row.top >= Math.max(screen.top, viewport.top) && row.bottom <= bottom + 1 / 64,
      cursor: !requireCursor || Boolean(cursor?.height && cursor.width && cursor.top >= row.top && cursor.bottom <= bottom + 1 / 64),
      capacity: viewport.bottom - row.bottom < first.height + 5,
    };
  }, requireCursor)).toEqual({ row: true, cursor: true, capacity: true });
}

const matrix = [
  { dpr: 1, height: 799, layout: 1, count: 1, status: true },
  { dpr: 1.25, height: 801, layout: 2, count: 2, status: true },
  { dpr: 1.5, height: 807, layout: 3, count: 2, status: true },
  { dpr: 1, height: 807, layout: 5, count: 3, status: true },
  { dpr: 1.25, height: 799, layout: 4, count: 4, status: true },
  { dpr: 1.5, height: 801, layout: 4, count: 4, status: false },
];

for (const { dpr, height, layout, count, status } of matrix) {
  test(`xterm tail fits at sizes 10–24 · layout ${layout} · ${height}px · DPR ${dpr} · status ${status}`, async ({ browser }) => {
    const page = await browser.newPage({ deviceScaleFactor: dpr, viewport: { width: 1160, height } });
    try {
      await page.addInitScript(({ layout, count, status }) => {
        const targets = ['prod', 'api', 'stage', 'logs'].slice(0, count).map(profile => ({ profile }));
        localStorage.setItem('terminal.openTabs', JSON.stringify([{
          id: 'layout-test', title: 'Fit', layout, horizontal: 53, vertical: 47, active: count - 1, targets,
        }]));
        localStorage.setItem('terminal.statusbar', JSON.stringify(status));
        localStorage.setItem('fixture.settings', JSON.stringify({ fontSize: 10 }));
      }, { layout, count, status });
      await fixture(page, { shellOutput: output });
      await page.getByRole('button', { name: /重新连接全部/ }).click();
      const active = region(page, count);
      const screen = active.locator('.xterm-screen');
      await expect(active.locator('.xterm-rows')).toContainText(prompt);
      await screen.click();
      const panes = Array.from({ length: count }, (_, i) => region(page, i + 1));
      for (let font = 10; font <= 24; font++) {
        if (font > 10) await screen.dispatchEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true });
        await frames(page);
        await Promise.all(panes.map((pane, index) => expectTail(pane, font, index === count - 1)));
        const geometry = await active.evaluate((el, index) => {
          const calls = (window as any).terminalFixture.calls as { cmd: string; params: { id: string; size: { cols: number; rows: number } } }[];
          const start = calls.filter(call => call.cmd === 'ssh_start')[index];
          const resize = calls.findLast(call => call.cmd === 'ssh_resize' && call.params.id === start.params.id);
          return { domRows: el.querySelector('.xterm-rows')!.childElementCount, ipc: (resize ?? start).params.size };
        }, count - 1);
        expect(geometry.domRows).toBe(geometry.ipc.rows);
        if (status) await expect(page.locator('.status')).toContainText(`${geometry.ipc.cols}×${geometry.ipc.rows}`);
      }
      if (layout === 1) {
        await screen.hover();
        await page.keyboard.down('Control');
        await page.mouse.wheel(0, 120);
        await page.keyboard.up('Control');
        await expectTail(active, 23);
        await screen.click();
        await page.keyboard.press('Control+0');
        await expectTail(active, 13);
        await page.keyboard.press('Control+,');
        const settings = page.getByRole('form', { name: '设置' });
        await settings.getByRole('button', { name: '外观' }).click();
        await settings.getByRole('slider', { name: '终端字号' }).fill('17');
        await settings.getByRole('switch', { name: '显示状态栏' }).click();
        await settings.getByRole('button', { name: '保存设置' }).click();
        await expect(page.locator('.status')).toBeHidden();
        await expectTail(active, 17);
        await page.setViewportSize({ width: 1073, height: 807 });
        await expectTail(active, 17);
        await page.getByRole('button', { name: '主机侧栏' }).click();
        const drawer = page.getByRole('complementary', { name: '主机抽屉' });
        await expect(drawer).toBeVisible();
        await expectTail(active, 17);
        await drawer.getByRole('button', { name: '固定抽屉' }).click();
        await expect(drawer).not.toHaveClass(/overlay/);
        await expectTail(active, 17);
        await drawer.getByRole('button', { name: '收起抽屉' }).click();
        await expectTail(active, 17);
      }
      if (layout === 4 && status) {
        await page.getByRole('button', { name: '放大', exact: true }).click();
        await expect(region(page, 1)).toBeHidden();
        await expectTail(active, 24);
        await page.getByRole('button', { name: '已放大', exact: true }).click();
        await Promise.all(panes.map((pane, index) => expectTail(pane, 24, index === count - 1)));
      }
    } finally {
      await page.close();
    }
  });
}
