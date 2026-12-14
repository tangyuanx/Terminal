import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fixture } from './fixture';

const pane = (page: Page, index: number) => page.getByRole('region', { name: `窗格 ${index}`, exact: true });
const screen = (page: Page, index: number) => pane(page, index).locator('.xterm-screen');
const textarea = (page: Page, index: number) => pane(page, index).locator('.xterm-helper-textarea');
const menu = (page: Page) => page.locator('.terminal-context');
const input = (page: Page) => page.evaluate(() =>
  (window as any).terminalFixture.calls.filter((call: any) => call.cmd === 'ssh_input')
    .map(({ params }: any) => ({ id: params.id, text: new TextDecoder().decode(Uint8Array.from(params.bytes)) })));

async function connect(page: Page, split: boolean, holdClipboard: boolean) {
  await fixture(page, { holdClipboard });
  await page.getByRole('button', { name: '快捷连接', exact: true }).first().click();
  await page.getByRole('dialog', { name: '快捷连接' }).getByRole('button', { name: /生产网关/ }).click();
  await expect(screen(page, 1)).toBeVisible();
  if (split) {
    await page.getByRole('tab', { name: '生产网关' }).click({ button: 'right' });
    await page.getByRole('button', { name: '向右拆分' }).click();
    await expect(screen(page, 2)).toBeVisible();
  }
  await screen(page, 1).click();
  await expect(textarea(page, 1)).toBeFocused();
  return page.evaluate(() => (window as any).terminalFixture.calls.filter((call: any) => call.cmd === 'ssh_start')
    .map((call: any): string => call.params.id));
}

async function readClipboard(page: Page) {
  await expect.poll(() => page.evaluate(() =>
    (window as any).terminalFixture.calls.filter((call: any) => call.cmd === 'clipboard_read').length)).toBe(1);
}

async function focusEvidence(page: Page, phase: string) {
  const focused = await page.evaluate(() => {
    const el = document.activeElement;
    return { tag: el?.tagName, class: el?.className, pane: el?.closest('.terminal-pane')?.getAttribute('aria-label') };
  });
  console.log(JSON.stringify({ phase, focused }));
}

async function recordMenuEvents(page: Page) {
  await page.evaluate(() => {
    const events: unknown[] = [];
    const describe = (el: Element | null) => ({ tag: el?.tagName, class: el?.className,
      pane: el?.closest('.terminal-pane')?.getAttribute('aria-label') });
    for (const type of ['contextmenu', 'pointerdown', 'mousedown', 'focusin', 'click']) {
      document.addEventListener(type, event => {
        if (event.target instanceof Element && event.target.closest('.terminal-pane')) {
          events.push({ type, trusted: event.isTrusted, target: describe(event.target), active: describe(document.activeElement) });
        }
      }, true);
    }
    const ipc = (window as any).__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    ipc.invoke = async (cmd: string, ...args: unknown[]) => {
      if (cmd !== 'clipboard_read') return invoke(cmd, ...args);
      events.push({ type: 'clipboard_read started', active: describe(document.activeElement) });
      const result = await invoke(cmd, ...args);
      events.push({ type: 'clipboard_read resolved', active: describe(document.activeElement) });
      return result;
    };
    Object.assign(window, { menuEvents: events });
  });
}

for (const { name, split, held } of [
  { name: 'single pane', split: false, held: false },
  { name: 'inactive split pane', split: true, held: false },
  { name: 'delayed clipboard in inactive split pane', split: true, held: true },
]) {
  test(`mouse paste keeps keyboard input in the target: ${name}`, async ({ page }) => {
    const ids = await connect(page, split, held);
    const target = split ? 2 : 1;
    const id = ids[target - 1];
    if (split) await expect(pane(page, target)).not.toHaveClass(/\bactive\b/);
    await recordMenuEvents(page);
    await focusEvidence(page, 'before right click');
    await screen(page, target).click({ button: 'right' });
    await focusEvidence(page, 'menu open');
    await menu(page).getByRole('button', { name: '粘贴', exact: true }).click();
    await readClipboard(page);
    await expect(menu(page)).toHaveCount(0);
    await focusEvidence(page, 'menu closed');
    if (held) {
      expect(await input(page)).toEqual([]);
      await page.evaluate(() => (window as any).terminalFixture.releaseClipboard());
    }
    await expect.poll(() => input(page)).toEqual([{ id, text: 'printf test' }]);
    await expect(pane(page, target).locator('.xterm-rows')).toContainText('printf test');
    await focusEvidence(page, 'paste displayed');
    await page.keyboard.press('Enter');
    await page.keyboard.press('x');
    const actual = await input(page);
    const events = await page.evaluate(() => (window as any).menuEvents);
    console.log(JSON.stringify({ events, inputs: actual.map(item => ({ text: item.text, pane: ids.indexOf(item.id) + 1 })) }));
    await expect.soft(textarea(page, target)).toBeFocused({ timeout: 1000 });
    await expect.poll(() => input(page), { timeout: 1000 }).toEqual([
      { id, text: 'printf test' }, { id, text: '\r' }, { id, text: 'x' },
    ]);
  });
}

async function startHeldPaste(page: Page, index: number) {
  await screen(page, index).click({ button: 'right' });
  await menu(page).getByRole('button', { name: '粘贴', exact: true }).click();
  await readClipboard(page);
  await expect(textarea(page, index)).toBeFocused();
  expect(await input(page)).toEqual([]);
}

async function resolveClipboard(page: Page) {
  await page.evaluate(async () => {
    (window as any).terminalFixture.releaseClipboard();
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
}

test('a pending paste is discarded after switching panes, even after returning', async ({ page }) => {
  const ids = await connect(page, true, true);
  await startHeldPaste(page, 2);
  await screen(page, 1).click();
  await expect(textarea(page, 1)).toBeFocused();
  await screen(page, 2).click();
  await resolveClipboard(page);
  await expect(textarea(page, 2)).toBeFocused();
  await page.keyboard.press('x');
  await expect.poll(() => input(page)).toEqual([{ id: ids[1], text: 'x' }]);
});

test('a pending paste leaves the shortcut-opened form in control', async ({ page }) => {
  await connect(page, false, true);
  await startHeldPaste(page, 1);
  await page.keyboard.press('Control+Shift+t');
  const field = page.getByRole('textbox', { name: '输入命令或连接地址' });
  await expect(field).toBeFocused();
  await resolveClipboard(page);
  await page.keyboard.press('x');
  await expect(field).toHaveValue('x');
  expect(await input(page)).toEqual([]);
});

test('a pending paste is discarded when its pane closes', async ({ page }) => {
  const ids = await connect(page, true, true);
  await startHeldPaste(page, 2);
  await pane(page, 2).getByRole('button', { name: '关闭窗格' }).click();
  await expect(pane(page, 2)).toHaveCount(0);
  await resolveClipboard(page);
  await screen(page, 1).click();
  await page.keyboard.press('x');
  await expect.poll(() => input(page)).toEqual([{ id: ids[0], text: 'x' }]);
});

for (const failure of [false, true]) {
  test(`terminal still takes input after an ${failure ? 'unavailable' : 'empty'} clipboard`, async ({ page }) => {
    const [id] = await connect(page, false, true);
    await startHeldPaste(page, 1);
    if (failure) {
      await page.evaluate(() => (window as any).terminalFixture.rejectClipboard());
      await expect(page.getByText('Error: fixture clipboard unavailable', { exact: true })).toBeVisible();
    } else {
      await page.evaluate(() => (window as any).terminalFixture.releaseClipboard(''));
    }
    await expect(textarea(page, 1)).toBeFocused();
    await page.keyboard.press('x');
    await expect.poll(() => input(page)).toEqual([{ id, text: 'x' }]);
  });
}

test('keyboard paste preserves xterm multiline and bracketed paste behavior', async ({ page }) => {
  const [id] = await connect(page, false, true);
  await page.evaluate(() => (window as any).terminalFixture.sendOutput('\x1b[?2004hbracket-fixture'));
  await expect(pane(page, 1).locator('.xterm-rows')).toContainText('bracket-fixture');
  await page.keyboard.press('Control+Shift+v');
  await readClipboard(page);
  await page.evaluate(() => (window as any).terminalFixture.releaseClipboard('first-fixture\nsecond-fixture'));
  await expect.poll(() => input(page)).toEqual([{ id, text: '\x1b[200~first-fixture\rsecond-fixture\x1b[201~' }]);
  await expect(textarea(page, 1)).toBeFocused();
});

test('copy, clear, and menu dismissal preserve the intended focus', async ({ page }) => {
  const [id] = await connect(page, false, false);
  const openMenu = () => screen(page, 1).click({ button: 'right' });
  await expect(pane(page, 1).locator('.xterm-rows')).toContainText('Ubuntu');
  const position = { x: 20, y: 8 };
  await screen(page, 1).dblclick({ position });
  await screen(page, 1).click({ button: 'right', position });
  await menu(page).getByRole('button', { name: '复制', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).terminalFixture.calls
    .filter((call: any) => call.cmd === 'clipboard_write').at(-1)?.params.text)).toBe('gateway');
  await expect(textarea(page, 1)).toBeFocused();

  await openMenu();
  await menu(page).getByRole('button', { name: '清空终端', exact: true }).click();
  await expect(pane(page, 1).locator('.xterm-rows')).not.toContainText('accepted authentication');
  await expect(textarea(page, 1)).toBeFocused();

  await openMenu();
  await menu(page).getByRole('button', { name: '粘贴', exact: true }).focus();
  await page.keyboard.press('Escape');
  await expect(menu(page)).toHaveCount(0);
  await expect(textarea(page, 1)).toBeFocused();
  expect(await input(page)).toEqual([]);

  await openMenu();
  const outside = page.getByRole('button', { name: '主机侧栏' });
  await outside.click();
  await expect(menu(page)).toHaveCount(0);
  await expect(outside).toBeFocused();

  await openMenu();
  await menu(page).getByRole('button', { name: '查找', exact: true }).click();
  await expect(page.getByRole('textbox', { name: '终端搜索内容' })).toBeFocused();
  await page.getByRole('button', { name: '关闭搜索' }).click();
  await page.keyboard.press('x');
  await expect.poll(() => input(page)).toEqual([{ id, text: 'x' }]);
});

test('SFTP path insertion returns input to the session that received the path', async ({ page }) => {
  const [id] = await connect(page, false, false);
  await page.getByRole('button', { name: '文件传输侧栏' }).click();
  const files = page.getByRole('complementary', { name: '文件传输抽屉' });
  await files.getByRole('button', { name: /gateway.conf/ }).first().hover();
  await files.getByRole('button', { name: '插入路径 gateway.conf', exact: true }).click();
  await expect(textarea(page, 1)).toBeFocused();
  await page.keyboard.press('x');
  await expect.poll(() => input(page)).toEqual([{ id, text: "'/home/ops/gateway.conf'" }, { id, text: 'x' }]);
});
