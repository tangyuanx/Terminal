import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Profile } from '../src/types';
import { fixture } from './fixture';

const pane = (page: Page, index: number) => page.getByRole('region', { name: `窗格 ${index}`, exact: true });
const sidebar = (page: Page) => page.getByRole('complementary', { name: '主机抽屉' });
const files = (page: Page) => page.getByRole('complementary', { name: '文件传输抽屉' });
const commands = (page: Page, command: string) => page.evaluate(cmd =>
  (window as any).terminalFixture.calls.filter((entry: { cmd: string }) => entry.cmd === cmd), command);

async function shot(page: Page, name: string, visibleTerminals: number[] = []) {
  const destination = process.env.TERMINAL_CAPTURE;
  if (!destination && !visibleTerminals.length) return;
  let png: Buffer | undefined;
  if (visibleTerminals.length) {
    await expect.poll(async () => {
      const regions = await Promise.all(visibleTerminals.map(index => pane(page, index).locator('.xterm-screen').boundingBox()));
      if (regions.some(region => !region)) return false;
      const capture = await page.screenshot({ animations: 'disabled', caret: 'hide' });
      const painted = await page.evaluate(async ({ base64, regions }) => {
        const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(base64), c => c.charCodeAt(0))]));
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext('2d')!;
        context.drawImage(bitmap, 0, 0);
        bitmap.close();
        return regions.every(region => {
          if (!region) return false;
          const pixels = context.getImageData(region.x, region.y, Math.max(1, region.width - 16), Math.min(200, region.height)).data;
          const background = (pixels[0] + pixels[1] + pixels[2]) / 3;
          let foreground = 0;
          for (let i = 0; i < pixels.length; i += 4) {
            const brightness = (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3;
            if (Math.abs(brightness - background) > 45) foreground++;
          }
          return foreground > 250;
        });
      }, { base64: capture.toString('base64'), regions });
      if (painted) png = capture;
      return painted;
    }).toBe(true);
  }
  if (!destination) return;
  await mkdir(destination, { recursive: true });
  const path = `${destination}/${name}.png`;
  if (png) await writeFile(path, png);
  else await page.screenshot({ path, animations: 'disabled', caret: 'hide' });
}

async function connect(page: Page, name = '生产网关') {
  await page.getByRole('button', { name: '快捷连接', exact: true }).first().click();
  await page.getByRole('dialog', { name: '快捷连接' }).getByRole('button', { name: new RegExp(name) }).click();
  await expect(page.getByText('SSH 已连接', { exact: true })).toBeVisible();
  await expect(pane(page, 1).locator('.xterm-screen')).toBeVisible();
}

const terminalRows = (page: Page, index = 1) => pane(page, index).locator('.xterm-rows');
const wheelEvent = (target: Locator, deltaY: number, deltaMode = 0) => target.evaluate((element, options) =>
  !element.dispatchEvent(new WheelEvent('wheel', { ...options, ctrlKey: true, bubbles: true, cancelable: true })),
{ deltaY, deltaMode });

test('Ctrl+wheel changes the terminal font and blocks browser and xterm wheel actions', async ({ page }) => {
  await fixture(page, { shellOutput: Array.from({ length: 180 }, (_, index) => `history line ${index}\r\n`).join('') });
  await connect(page);
  const terminal = pane(page, 1).locator('.xterm-screen');
  await expect(terminalRows(page)).toContainText('history line 179');
  await terminal.hover();
  await page.evaluate(() => {
    window.addEventListener('wheel', event => {
      requestAnimationFrame(() => {
        document.body.dataset.wheel = [event.isTrusted, event.ctrlKey, event.cancelable, event.defaultPrevented].join(',');
      });
    }, { capture: true, passive: true });
  });

  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -120);
  await expect(terminalRows(page)).toHaveCSS('font-size', '14px');
  await expect(page.locator('body')).toHaveAttribute('data-wheel', 'true,true,true,true');
  await page.mouse.wheel(0, 120);
  await expect(terminalRows(page)).toHaveCSS('font-size', '13px');
  await expect(terminalRows(page)).toContainText('history line 179');
  await expect(page.getByRole('button', { name: /跟随尾部/ })).toHaveCount(0);
  await page.keyboard.up('Control');

  await page.mouse.wheel(0, -420);
  const bottom = page.getByRole('button', { name: /跟随尾部/ });
  await expect(bottom).toBeVisible();
  await expect(terminalRows(page)).not.toContainText('history line 179');
  await expect(terminalRows(page)).toHaveCSS('font-size', '13px');
  await bottom.click();
  await expect(terminalRows(page)).toContainText('history line 179');

  await page.evaluate(() => (window as any).terminalFixture.sendOutput('\x1b[?1000h\x1b[?1006h'));
  await expect(pane(page, 1).locator('.xterm')).toHaveClass(/enable-mouse-events/);
  await terminal.hover();
  await page.mouse.wheel(0, 120);
  await expect.poll(async () => (await commands(page, 'ssh_input')).length).toBeGreaterThan(0);
  const inputCount = (await commands(page, 'ssh_input')).length;
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -120);
  await expect(terminalRows(page)).toHaveCSS('font-size', '14px');
  await page.keyboard.up('Control');
  expect(await commands(page, 'ssh_input')).toHaveLength(inputCount);
});

test('Ctrl+wheel handles precise deltas, limits and scrollable UI outside the terminal', async ({ page }) => {
  await fixture(page, { shellOutput: Array.from({ length: 180 }, (_, index) => `history line ${index}\r\n`).join('') });
  await connect(page);
  const terminal = pane(page, 1).locator('.xterm-screen');
  const size = (px: number) => expect(terminalRows(page)).toHaveCSS('font-size', `${px}px`);
  expect(await wheelEvent(terminal, -35)).toBe(true);
  await size(13);
  expect(await wheelEvent(terminal, 30)).toBe(true);
  expect(await wheelEvent(terminal, 21)).toBe(true);
  await size(12);
  expect(await wheelEvent(terminal, 48)).toBe(true);
  await size(12);
  expect(await wheelEvent(terminal, 2)).toBe(true);
  await size(11);
  expect(await wheelEvent(terminal, 1000)).toBe(true);
  await size(10);
  expect(await wheelEvent(terminal, 1, 2)).toBe(true);
  await size(10);
  expect(await wheelEvent(terminal, -3, 1)).toBe(true);
  await size(11);
  for (let next = 12; next <= 24; next++) expect(await wheelEvent(terminal, -9, 1)).toBe(true);
  await size(24);
  expect(await wheelEvent(terminal, -1, 2)).toBe(true);
  await size(24);

  await terminal.click();
  await page.keyboard.press('Control+0');
  await size(13);
  await page.keyboard.press('Control+Equal');
  await size(14);
  await page.keyboard.press('Control+Minus');
  await size(13);

  await page.getByRole('button', { name: '主机侧栏' }).click();
  expect(await wheelEvent(sidebar(page).locator('.sidebar-list'), -120)).toBe(false);
  await sidebar(page).getByRole('button', { name: '收起抽屉' }).click();
  await page.keyboard.press('Control+Shift+e');
  expect(await wheelEvent(files(page), -120)).toBe(false);
  await files(page).getByRole('button', { name: '收起抽屉' }).click();

  await page.getByRole('button', { name: '记录中' }).click();
  const log = page.getByRole('dialog', { name: '会话日志预览' });
  await log.getByRole('button', { name: '当前终端缓冲区' }).click();
  const preview = log.locator('pre');
  expect(await wheelEvent(preview, -120)).toBe(false);
  await preview.hover();
  await page.mouse.wheel(0, 400);
  await expect.poll(() => preview.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  await log.getByRole('button', { name: '关闭日志预览' }).click();

  await page.keyboard.press('Control+,');
  const settings = page.getByRole('form', { name: '设置' });
  await settings.getByRole('button', { name: '外观' }).click();
  const slider = settings.getByRole('slider', { name: '终端字号' });
  expect(await wheelEvent(slider, -120)).toBe(false);
  await expect(slider).toHaveValue('13');
  await expect(slider).toHaveAttribute('min', '10');
  await expect(slider).toHaveAttribute('max', '24');
});

test('font changes fit every visible pane, serialize settings writes and survive restart', async ({ page }) => {
  await fixture(page, { holdSettingsSave: true });
  await connect(page);
  await page.getByRole('button', { name: '主机侧栏' }).click();
  const host = sidebar(page).getByRole('button', { name: /API 服务 deploy/ });
  const transfer = await page.evaluateHandle(() => new DataTransfer());
  await host.dispatchEvent('dragstart', { dataTransfer: transfer });
  const rectangle = (await pane(page, 1).boundingBox())!;
  await pane(page, 1).dispatchEvent('dragover', { dataTransfer: transfer, clientX: rectangle.x + rectangle.width - 10, clientY: rectangle.y + rectangle.height / 2 });
  await pane(page, 1).dispatchEvent('drop', { dataTransfer: transfer });
  await expect(terminalRows(page, 2)).toContainText('api-02');
  if (await sidebar(page).isVisible()) await sidebar(page).getByRole('button', { name: '收起抽屉' }).click();
  const [first, second] = (await commands(page, 'ssh_start')).map(({ params }) => params.id);
  const currentGeometry = async (id: string) => {
    const resize = (await commands(page, 'ssh_resize')).filter(({ params }) => params.id === id).at(-1);
    if (resize) return resize.params.size;
    return (await commands(page, 'ssh_start')).find(({ params }) => params.id === id)?.params.size;
  };
  const activeGeometry = page.getByRole('contentinfo').getByText(/^\d+×\d+$/);
  const assertFits = async (id: string, index: number) => {
    const geometry = await currentGeometry(id);
    expect(geometry.cols).toBeGreaterThan(0);
    expect(geometry.rows).toBeGreaterThan(0);
    await expect(terminalRows(page, index).locator(':scope > div')).toHaveCount(geometry.rows);
    return geometry;
  };
  await pane(page, 1).locator('.xterm-screen').click();
  const before = await Promise.all([assertFits(first, 1), assertFits(second, 2)]);
  await wheelEvent(pane(page, 2).locator('.xterm-screen'), -100);
  await expect(terminalRows(page, 1)).toHaveCSS('font-size', '14px');
  await expect(terminalRows(page, 2)).toHaveCSS('font-size', '14px');
  const after = await Promise.all([assertFits(first, 1), assertFits(second, 2)]);
  for (const [index, geometry] of after.entries()) {
    expect(geometry.cols).toBeLessThan(before[index].cols);
    expect(geometry.rows).toBeLessThan(before[index].rows);
  }
  await expect(activeGeometry).toHaveText(`${after[0].cols}×${after[0].rows}`);
  await pane(page, 2).locator('.xterm-screen').click();
  await expect(activeGeometry).toHaveText(`${after[1].cols}×${after[1].rows}`);
  await expect.poll(async () => (await commands(page, 'save_settings')).length).toBe(1);

  await page.keyboard.press('Control+Shift+z');
  await expect(pane(page, 1)).toHaveCount(0);
  const hiddenSize = await currentGeometry(first);
  await wheelEvent(pane(page, 2).locator('.xterm-screen'), -100);
  await expect(terminalRows(page, 2)).toHaveCSS('font-size', '15px');
  expect(await currentGeometry(first)).toEqual(hiddenSize);
  await page.keyboard.press('Control+Shift+z');
  await expect(terminalRows(page, 1)).toHaveCSS('font-size', '15px');
  expect((await assertFits(first, 1)).rows).toBeLessThan(hiddenSize.rows);

  await page.keyboard.press('Control+,');
  const settings = page.getByRole('form', { name: '设置' });
  await settings.getByRole('button', { name: '会话记录' }).click();
  await settings.getByRole('switch', { name: '去除颜色控制符' }).click();
  await settings.getByRole('button', { name: '保存设置' }).click();
  expect(await commands(page, 'save_settings')).toHaveLength(1);
  await page.evaluate(() => (window as any).terminalFixture.releaseSettingsSave());
  await expect(settings).toHaveCount(0);
  const writes = await commands(page, 'save_settings');
  expect(writes.length).toBeGreaterThan(1);
  expect(writes.slice(1).map(call => call.params.settings.fontSize)).toEqual(Array(writes.length - 1).fill(15));
  expect(writes.at(-1)?.params.settings.logs.stripAnsi).toBe(false);

  await wheelEvent(pane(page, 2).locator('.xterm-screen'), -100);
  await page.getByRole('button', { name: '关闭窗口' }).click();
  await expect.poll(async () => (await commands(page, 'window_action')).at(-1)?.params.action).toBe('close');
  const trace = await page.evaluate(() => (window as any).terminalFixture.calls.map((call: { cmd: string }) => call.cmd));
  expect(trace.lastIndexOf('save_settings')).toBeLessThan(trace.lastIndexOf('window_action'));
  await page.reload();
  await expect(terminalRows(page, 1)).toHaveCSS('font-size', '16px');
  await expect(terminalRows(page, 2)).toHaveCSS('font-size', '16px');

  // Reload inside the same event turn, before the pending font's debounced IPC.
  await Promise.all([
    page.waitForEvent('load'),
    pane(page, 1).locator('.xterm-screen').evaluate(element => {
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, bubbles: true, cancelable: true }));
      location.reload();
    }),
  ]);
  await expect(terminalRows(page)).toHaveCSS('font-size', '17px');
  const restoredSave = (await commands(page, 'save_settings')).at(-1)?.params.settings;
  expect(restoredSave).toMatchObject({ fontSize: 17, logs: { stripAnsi: false } });
  await page.evaluate(() => (window as any).terminalFixture.releaseSettingsSave());
  await expect.poll(() => page.evaluate(() => localStorage.getItem('terminal.pendingFontSize'))).toBeNull();
});

test('production chrome, drawers, moving live sessions, split resize, zoom and broadcast', async ({ page }) => {
  await fixture(page);
  await expect(page.locator('.titlebar')).toHaveCSS('height', '40px');
  await expect(page.locator('.status')).toHaveCSS('height', '24px');
  await page.getByRole('button', { name: '最小化窗口' }).click();
  await page.getByRole('button', { name: '最大化或还原窗口' }).click();
  expect((await commands(page, 'window_action')).map(entry => entry.params.action)).toEqual(['minimize', 'maximize']);
  await connect(page);
  await expect(pane(page, 1).locator('.xterm-rows')).toContainText('accepted authentication');
  await shot(page, '01-dark-single', [1]);

  await page.keyboard.press('Control+b');
  await expect(sidebar(page)).toHaveCSS('width', '280px');
  await expect(sidebar(page)).toHaveClass(/overlay/);
  await pane(page, 1).click({ position: { x: 800, y: 170 } });
  await expect(sidebar(page)).toHaveCount(0);
  await page.getByRole('button', { name: '主机侧栏' }).click();
  await sidebar(page).getByRole('button', { name: '固定抽屉' }).click();
  await expect(sidebar(page)).not.toHaveClass(/overlay/);
  const host = sidebar(page).getByRole('button', { name: /API 服务 deploy/ });
  const transfer = await page.evaluateHandle(() => new DataTransfer());
  await host.dispatchEvent('dragstart', { dataTransfer: transfer });
  const rectangle = (await pane(page, 1).boundingBox())!;
  await pane(page, 1).dispatchEvent('dragover', { dataTransfer: transfer, clientX: rectangle.x + rectangle.width - 10, clientY: rectangle.y + rectangle.height / 2 });
  await expect(page.getByText('向右分屏', { exact: true })).toBeVisible();
  await shot(page, '02-host-drawer-drop');
  await pane(page, 1).dispatchEvent('drop', { dataTransfer: transfer });
  await expect(pane(page, 2)).toContainText('API 服务');
  const divider = page.getByRole('separator', { name: '左右分屏分割线' });
  await divider.focus();
  await page.keyboard.press('ArrowRight');
  await expect(divider).toHaveAttribute('aria-valuenow', '53');
  await sidebar(page).getByRole('button', { name: '收起抽屉' }).click();

  await pane(page, 1).locator('.xterm-screen').click();
  await page.keyboard.press('Control+Shift+z');
  await expect(pane(page, 2)).toHaveCount(0);
  await page.keyboard.press('Control+Shift+z');
  await expect(pane(page, 2)).toBeVisible();
  await pane(page, 2).locator('.ph').dispatchEvent('dragstart', { dataTransfer: transfer });
  await page.locator('.titlebar').dispatchEvent('dragover', { dataTransfer: transfer });
  await page.locator('.titlebar').dispatchEvent('drop', { dataTransfer: transfer });
  await expect(page.getByRole('tab', { name: 'API 服务' })).toHaveAttribute('aria-selected', 'true');
  expect(await commands(page, 'ssh_start')).toHaveLength(2);
  expect(await commands(page, 'ssh_close')).toHaveLength(0);
  await page.getByRole('tab', { name: 'API 服务' }).dblclick();
  await page.getByRole('textbox', { name: '标签页名称' }).fill('API 联调');
  await page.getByRole('textbox', { name: '标签页名称' }).press('Enter');
  await expect(page.getByRole('tab', { name: 'API 联调' })).toBeVisible();
  await page.getByRole('tab', { name: '生产网关' }).click();
  await page.getByRole('button', { name: '主机侧栏' }).click();
  for (const name of ['预发布', '日志节点', 'API 服务']) {
    const host = sidebar(page).locator('.profile-row').filter({ hasText: name });
    await host.dispatchEvent('dragstart', { dataTransfer: transfer });
    const area = (await pane(page, 1).boundingBox())!;
    await pane(page, 1).dispatchEvent('dragover', { dataTransfer: transfer, clientX: area.x + area.width - 10, clientY: area.y + area.height / 2 });
    await pane(page, 1).dispatchEvent('drop', { dataTransfer: transfer });
  }
  await sidebar(page).getByRole('button', { name: '收起抽屉' }).click();
  await expect(pane(page, 4).locator('.xterm-screen')).toBeVisible();
  for (const index of [1, 2, 3, 4]) await expect(pane(page, index).locator('.xterm-rows')).toContainText('accepted authentication');
  await shot(page, '05-quad', [1, 2, 3, 4]);
  await page.getByRole('button', { name: '广播', exact: true }).click();
  await expect(page.getByRole('button', { name: '广播到 4 个窗格' })).toBeVisible();
  await pane(page, 1).locator('.xterm-screen').click();
  await page.keyboard.type('x');
  await expect.poll(async () => (await commands(page, 'ssh_input')).length).toBe(4);
  await page.getByRole('tab', { name: 'API 联调' }).click({ button: 'middle' });
  await expect(page.getByRole('tab', { name: 'API 联调' })).toHaveCount(0);
  await expect.poll(async () => (await commands(page, 'ssh_close')).length).toBe(1);
});

test('inline credentials, settings, search and genuine xterm buffer log export', async ({ page }) => {
  await fixture(page, { hostKey: true, unavailable: true });
  await page.keyboard.press('Control+Shift+t');
  await page.getByRole('textbox', { name: '输入命令或连接地址' }).fill('user@direct.example:2222');
  await page.getByRole('textbox', { name: '输入命令或连接地址' }).press('Enter');
  await expect(page.getByText(/SHA256:fixtureFingerprint/)).toBeVisible();
  await shot(page, '11-inline-fingerprint');
  await page.getByRole('button', { name: '信任并连接' }).click();
  await page.getByRole('textbox', { name: '密码' }).fill('fixture-password');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(pane(page, 1).locator('.xterm-rows')).toContainText('accepted authentication');
  await pane(page, 1).locator('.xterm-screen').click();
  await page.keyboard.insertText('终端');
  await expect.poll(async () => (await commands(page, 'ssh_input')).length).toBe(1);
  expect((await commands(page, 'ssh_input')).at(-1).params.bytes).toEqual([...Buffer.from('终端')]);
  await page.keyboard.press('Control+f');
  await page.getByRole('textbox', { name: '终端搜索内容' }).fill('worker');
  await expect(page.locator('.find-n')).toContainText('/');
  await page.getByRole('button', { name: '只看告警' }).click();
  await expect(page.getByLabel('警告与错误')).toContainText('upstream timed out');
  await page.getByRole('button', { name: '只看告警' }).click();
  await page.getByRole('button', { name: '关闭搜索' }).click();
  const output = pane(page, 1).locator('.xterm-screen');
  await output.click({ button: 'right' });
  await page.getByRole('button', { name: '添加为高亮规则' }).click();
  await expect.poll(async () => (await commands(page, 'save_settings')).length).toBe(1);
  await output.click({ button: 'right' });
  await page.getByRole('button', { name: '查看会话日志' }).click();
  const log = page.getByRole('dialog', { name: '会话日志预览' });
  await expect(log).toContainText('upstream timed out');
  await expect(log.getByRole('button', { name: '会话档案' })).toHaveAttribute('aria-pressed', 'true');
  await expect(log).toContainText('older archived line');
  await log.getByRole('button', { name: '导出完整 .log' }).click();
  await expect.poll(async () => (await commands(page, 'archive_export')).length).toBe(1);
  await log.getByRole('button', { name: '当前终端缓冲区' }).click();
  const download = page.waitForEvent('download');
  await log.getByRole('button', { name: '导出缓冲区 .log' }).click();
  const exported = await download;
  expect(exported.suggestedFilename()).toMatch(/\.log$/);
  expect(await readFile((await exported.path())!, 'utf8')).toContain('upstream timed out');
  await log.getByRole('button', { name: '关闭日志预览' }).click();

  await page.keyboard.press('Control+,');
  const settings = page.getByLabel('设置', { exact: true });
  await expect(settings.getByRole('heading', { name: '高亮规则' })).toBeVisible();
  await shot(page, '06-highlights');
  await settings.getByRole('button', { name: '添加规则' }).click();
  await settings.getByLabel('匹配内容 6').fill('http [45][0-9]{2}');
  await settings.getByLabel('匹配类型 6').selectOption('regex');
  await settings.getByLabel('规则 6 区分大小写').click();
  await settings.getByRole('button', { name: '保存设置' }).click();
  expect((await commands(page, 'save_settings')).at(-1).params.settings.rules.at(-1)).toMatchObject({ regex: true, caseSensitive: true });
  await page.keyboard.press('Control+,');
  for (const section of ['会话记录', '主机', '命令片段', '键盘快捷键', '关于', '外观']) {
    await settings.getByRole('navigation').getByRole('button', { name: section, exact: true }).click();
    await expect(settings.getByRole('heading', { name: section, exact: true })).toBeVisible();
    if (section === '会话记录') await shot(page, '15-settings-logs');
    if (section === '键盘快捷键') {
      await settings.getByRole('button', { name: '录制 命令面板' }).click();
      await page.keyboard.press('Control+Alt+p');
      await expect(settings.getByRole('button', { name: '录制 命令面板' })).toHaveText('Ctrl+Alt+P');
    }
  }
  await shot(page, '16-settings-appearance');
  await settings.getByRole('button', { name: '浅色', exact: true }).click();
  await settings.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(page.locator('.workspace')).toHaveAttribute('data-theme', 'light');
  await shot(page, '07-light-single', [1]);
  await output.click();
  await page.keyboard.press('Control+f');
  await page.getByRole('textbox', { name: '终端搜索内容' }).fill('worker');
  await shot(page, '08-light-search');
  await page.getByRole('button', { name: '关闭搜索' }).click();
  await page.keyboard.press('Control+Alt+p');
  await shot(page, '08b-light-command');
  await page.getByRole('textbox', { name: '输入命令或连接地址' }).fill('@api');
  await expect(page.getByRole('dialog', { name: '命令面板' }).getByRole('button', { name: /API 服务/ })).toBeVisible();
});

test('SFTP drawer uses connected session and exposes list, preview, transfer and deletion', async ({ page }) => {
  await fixture(page);
  await page.getByRole('button', { name: '文件传输侧栏' }).click();
  await expect(files(page)).toContainText('切换到已连接的 SSH');
  await connect(page);
  await page.getByRole('button', { name: '文件传输侧栏' }).click();
  await files(page).getByRole('button', { name: '固定抽屉' }).click();
  await expect(files(page).getByRole('button', { name: /gateway.conf/ })).toBeVisible();
  await expect(pane(page, 1).locator('.xterm-rows')).toContainText('accepted authentication');
  await shot(page, '03-sftp-list', [1]);
  await files(page).getByRole('button', { name: /gateway.conf/ }).click();
  const preview = page.getByRole('dialog', { name: '远端文件预览' });
  await expect(preview.getByRole('textbox')).toHaveValue(/listen = 8443/);
  await shot(page, '04-sftp-preview');
  await preview.getByRole('textbox').fill('listen = 9443');
  await preview.getByRole('button', { name: '保存修改' }).click();
  await expect.poll(async () => (await commands(page, 'sftp_request')).filter(item => item.params.request.kind === 'save').length).toBe(1);
  await preview.getByRole('button', { name: '关闭文件预览' }).click();
  await files(page).locator('input[type=file]').setInputFiles({ name: 'isolated.txt', mimeType: 'text/plain', buffer: Buffer.alloc(640 * 1024, 0x58) });
  const row = files(page).locator('.sftp-row').filter({ hasText: 'isolated.txt' });
  await expect(row).toBeVisible();
  await row.hover();
  expect((await commands(page, 'sftp_upload_chunk')).map(call => call.params.bytes)).toEqual([262144, 262144, 131072]);
  await row.getByRole('button', { name: '下载 isolated.txt' }).click();
  await expect(files(page).getByText(/已下载到 .*isolated.txt/)).toBeVisible();
  await row.hover();
  await row.getByRole('button', { name: '删除 isolated.txt' }).click();
  await page.getByRole('dialog', { name: '删除远端文件' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect(row).toHaveCount(0);
  await files(page).getByRole('button', { name: '新建文件夹' }).click();
  await files(page).getByRole('textbox', { name: '新建远端文件夹名称' }).fill('backup');
  await files(page).getByRole('button', { name: '创建' }).click();
  await expect(files(page).getByRole('button', { name: /backup/ })).toBeVisible();
  await page.evaluate(() => (window as any).terminalFixture.sendOutput('\x1b]7;file://gateway/home/ops/backup\x07'));
  await expect(files(page).getByLabel('远端面包屑')).toContainText('/backup');
  await files(page).getByRole('button', { name: '输入远端路径' }).click();
  await files(page).getByRole('textbox', { name: '远端路径' }).fill('/home/ops');
  await files(page).getByRole('button', { name: '转到' }).click();
  await expect(files(page).getByRole('button', { name: /gateway.conf/ })).toBeVisible();

});

test('SFTP download directory applies to row and preview downloads and can be reset', async ({ page }) => {
  await fixture(page);
  await connect(page);
  await page.getByRole('button', { name: '文件传输侧栏' }).click();
  const drawer = files(page);
  const choose = drawer.getByRole('button', { name: '选择本地下载目录' });
  const directory = 'D:/文件/Terminal downloads';
  const row = drawer.locator('.sftp-row').filter({ hasText: 'gateway.conf' });
  await expect(drawer.getByText('系统下载目录', { exact: true })).toBeVisible();
  await row.hover();
  await row.getByRole('button', { name: '下载 gateway.conf' }).click();
  await expect(drawer.getByText('已下载到 /fixtures/Downloads/gateway.conf')).toBeVisible();

  await page.evaluate(path => { (window as any).terminalFixture.downloadDirectory = path; }, directory);
  await choose.click();
  await expect(drawer.getByText(directory, { exact: true })).toBeVisible();
  expect(await commands(page, 'sftp_download')).toHaveLength(1);
  await row.hover();
  await row.getByRole('button', { name: '下载 gateway.conf' }).click();
  await expect(drawer.getByText(`已下载到 ${directory}/gateway.conf`)).toBeVisible();

  await drawer.getByRole('button', { name: /README.md/ }).click();
  const preview = page.getByRole('dialog', { name: '远端文件预览' });
  await preview.getByRole('button', { name: '下载', exact: true }).click();
  await preview.getByRole('button', { name: '关闭文件预览' }).click();
  await expect(drawer.getByText(`已下载到 ${directory}/README.md`)).toBeVisible();

  await drawer.getByRole('button', { name: '使用默认下载目录' }).click();
  await expect(drawer.getByText('系统下载目录', { exact: true })).toBeVisible();
  await row.hover();
  await row.getByRole('button', { name: '下载 gateway.conf' }).click();
  await expect(drawer.getByText('已下载到 /fixtures/Downloads/gateway.conf')).toBeVisible();
  expect((await commands(page, 'sftp_download')).map(entry => [entry.params.path, entry.params.directory])).toEqual([
    ['/home/ops/gateway.conf', null], ['/home/ops/gateway.conf', directory],
    ['/home/ops/README.md', directory], ['/home/ops/gateway.conf', null],
  ]);
});

test('SFTP download directory cancellation keeps the current destination and queues nothing', async ({ page }) => {
  await fixture(page);
  await connect(page);
  await page.getByRole('button', { name: '文件传输侧栏' }).click();
  const drawer = files(page);
  const choose = drawer.getByRole('button', { name: '选择本地下载目录' });

  await choose.click();
  await expect(choose).toBeEnabled();
  await expect(drawer.getByText('系统下载目录', { exact: true })).toBeVisible();
  expect(await commands(page, 'sftp_download')).toHaveLength(0);
  await page.evaluate(() => { (window as any).terminalFixture.downloadDirectory = 'D:/Downloads'; });
  await choose.click();
  await expect(drawer.getByText('D:/Downloads', { exact: true })).toBeVisible();
  await page.evaluate(() => { (window as any).terminalFixture.downloadDirectory = null; });
  await choose.click();
  await expect(choose).toBeEnabled();
  await expect(drawer.getByText('D:/Downloads', { exact: true })).toBeVisible();
  expect(await commands(page, 'sftp_choose_download_directory')).toHaveLength(3);
  expect(await commands(page, 'sftp_download')).toHaveLength(0);
  await expect(drawer.locator('.sftp-queue')).toHaveCount(0);

  await page.evaluate(() => { (window as any).terminalFixture.failSftpDownload = true; });
  const row = drawer.locator('.sftp-row').filter({ hasText: 'gateway.conf' });
  await row.hover();
  await row.getByRole('button', { name: '下载 gateway.conf' }).click();
  await expect(drawer.locator('.sftp-queue')).toContainText('fixture download directory unavailable');
  await expect(drawer.getByText(/已下载到/)).toHaveCount(0);
});

test('window topmost shares native state across titlebar, palette and shortcut and restores it', async ({ page }) => {
  await fixture(page);
  const button = page.getByRole('button', { name: '窗口置顶', exact: true });
  const mutations = async () => (await commands(page, 'window_always_on_top')).map(entry => entry.params.enabled)
    .filter(enabled => typeof enabled === 'boolean');
  await expect(button).toHaveAttribute('aria-pressed', 'false');
  await button.focus();
  await page.keyboard.press('Space');
  await expect(button).toHaveAttribute('aria-pressed', 'true');

  await page.keyboard.press('Control+Shift+P');
  const palette = page.getByRole('dialog', { name: '命令面板' });
  await palette.getByRole('textbox').fill('窗口置顶');
  await palette.getByRole('button', { name: /取消窗口置顶/ }).click();
  await expect(button).toHaveAttribute('aria-pressed', 'false');
  await connect(page);
  await pane(page, 1).locator('.xterm-screen').click();
  await page.keyboard.press('Control+Shift+F12');
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  expect(await mutations()).toEqual([true, false, true]);
  expect(await commands(page, 'ssh_input')).toHaveLength(0);
  expect(await commands(page, 'window_action')).toHaveLength(0);

  await page.reload();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  expect(await mutations()).toEqual([true]);
  await page.keyboard.press('Control+Shift+F12');
  await expect(button).toHaveAttribute('aria-pressed', 'false');
  await page.reload();
  await expect(button).toHaveAttribute('aria-pressed', 'false');
  expect(await mutations()).toEqual([false]);
});

test('window topmost reports refused changes during restoration and from the titlebar', async ({ page }) => {
  await page.addInitScript(() => { localStorage.setItem('terminal.alwaysOnTop', 'true'); });
  await fixture(page, { failTopmost: true });
  const button = page.getByRole('button', { name: '窗口置顶', exact: true });
  await expect(page.getByText(/无法恢复窗口置顶/)).toBeVisible();
  await expect(button).toHaveAttribute('aria-pressed', 'false');
  await button.click();
  await expect(page.getByText(/无法切换窗口置顶/)).toBeVisible();
  await expect(button).toHaveAttribute('aria-pressed', 'false');
  expect(await page.evaluate(() => localStorage.getItem('terminal.alwaysOnTop'))).toBe('true');
  expect((await commands(page, 'window_always_on_top')).filter(entry => entry.params.enabled === true)).toHaveLength(2);
});

test('window topmost default shortcut leaves an existing user binding intact', async ({ page }) => {
  await page.addInitScript(() => { localStorage.setItem('terminal.keys', JSON.stringify({ commands: 'Ctrl+Shift+F12' })); });
  await fixture(page);
  const button = page.getByRole('button', { name: '窗口置顶', exact: true });
  await expect(button).toHaveAttribute('aria-pressed', 'false');
  await expect(button).not.toHaveAttribute('aria-keyshortcuts', /./);
  await page.keyboard.press('Control+Shift+F12');
  await expect(page.getByRole('dialog', { name: '命令面板' })).toBeVisible();
  expect((await commands(page, 'window_always_on_top')).map(entry => entry.params.enabled)).toEqual([null]);
});

async function deliveryHit(page: Page, ticket: string, instance?: string) {
  await expect.poll(async () => (await commands(page, 'plugin:event|listen')).some(call => call.params.event === 'tools-delivery-hit')).toBe(true);
  const screen = pane(page, 1).locator('.xterm-screen');
  await expect(screen).toBeVisible();
  const box = (await screen.boundingBox())!;
  await page.evaluate(({ point, ticket, instance }) => (window as any).terminalFixture.deliveryHit(point, ticket, instance),
    { point: { x: box.x + box.width / 2, y: box.y + box.height / 2 }, ticket, instance });
}

test('delivery authorization binds directly after capture and revokes only the captured instance', async ({ page }) => {
  await fixture(page, { delivery: true });
  await connect(page);
  const instance = (await commands(page, 'ssh_start'))[0].params.id;
  const dialog = page.getByRole('dialog', { name: '允许三级包后台投递' });
  const answers = async () => (await commands(page, 'tools_delivery_answer')).map(entry => entry.params);
  const granted = () => page.evaluate(id => (window as any).terminalFixture.deliveryGranted(id), instance);

  await deliveryHit(page, 'uncaptured');
  await expect.poll(answers).toEqual([{ ticket: 'uncaptured', approved: false }]);
  await expect(dialog).toHaveCount(0);
  await deliveryHit(page, 'valid', instance);
  await expect(dialog).toHaveCount(0);
  expect((await commands(page, 'tools_delivery_capture')).at(-1)?.params).toMatchObject({ ticket: 'valid', instance });
  await expect.poll(granted).toBe(true);
  expect(await answers()).toEqual([{ ticket: 'uncaptured', approved: false }, { ticket: 'valid', approved: true }]);

  await page.keyboard.press('Control+Shift+P');
  const palette = page.getByRole('dialog', { name: '命令面板' });
  await palette.getByRole('textbox').fill('撤销此窗格的后台投递授权');
  await palette.getByRole('button', { name: '撤销此窗格的后台投递授权' }).click();
  await expect(page.getByText('已撤销此窗格的后台投递授权', { exact: true })).toBeVisible();
  expect((await commands(page, 'tools_delivery_revoke')).map(call => call.params)).toEqual([{ instance }]);
  expect(await granted()).toBe(false);
  expect(await commands(page, 'ssh_input')).toHaveLength(0);
});

test('delivery authorization fails closed on disconnect, reconnect and pane closure', async ({ page }) => {
  await fixture(page, { delivery: true });
  await connect(page);
  const original = (await commands(page, 'ssh_start'))[0].params.id;
  const dialog = page.getByRole('dialog', { name: '允许三级包后台投递' });
  const answers = async () => (await commands(page, 'tools_delivery_answer')).map(entry => entry.params);
  const granted = (id: string) => page.evaluate(instance => (window as any).terminalFixture.deliveryGranted(instance), id);
  await deliveryHit(page, 'before-disconnect', original);
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => granted(original)).toBe(true);
  await page.evaluate(id => (window as any).terminalFixture.closeDeliverySession(id), original);
  await expect.poll(() => granted(original)).toBe(false);
  await pane(page, 1).getByRole('button', { name: /重新连接/ }).click();
  await expect(page.getByText('SSH 已连接', { exact: true })).toBeVisible();
  const replacement = (await commands(page, 'ssh_start')).at(-1)?.params.id;
  expect(replacement).toBeTruthy();
  expect(replacement).not.toBe(original);
  await deliveryHit(page, 'wrong-instance', original);
  await expect.poll(answers).toHaveLength(2);
  expect((await answers()).at(-1)).toEqual({ ticket: 'wrong-instance', approved: false });
  await expect(dialog).toHaveCount(0);

  await deliveryHit(page, 'replacement', replacement);
  await expect.poll(() => granted(replacement)).toBe(true);
  expect(await granted(original)).toBe(false);
  await page.keyboard.press('Control+Shift+P');
  const palette = page.getByRole('dialog', { name: '命令面板' });
  await palette.getByRole('textbox').fill('左右分屏');
  await palette.getByRole('button', { name: '左右分屏' }).click();
  await pane(page, 1).getByRole('button', { name: '关闭窗格' }).click();
  await expect.poll(async () => (await commands(page, 'ssh_close')).some(call => call.params.id === replacement)).toBe(true);
  expect(await granted(replacement)).toBe(false);
  expect(await commands(page, 'ssh_input')).toHaveLength(0);
});

test('saved profiles and workspaces restore layout through independent sessions', async ({ page }) => {
  await fixture(page);
  await page.getByRole('button', { name: '主机侧栏' }).click();
  await sidebar(page).getByRole('button', { name: '固定抽屉' }).click();
  await sidebar(page).getByRole('button', { name: '新建主机' }).click();
  const host = page.getByRole('dialog', { name: '新建会话' });
  await host.getByLabel('会话名称').fill('实验主机');
  await host.getByLabel('主机', { exact: true }).fill('lab.example');
  await host.getByLabel('用户名').fill('fixture');
  await host.getByRole('combobox', { name: '分组' }).fill('实验室');
  await host.getByLabel('密码', { exact: true }).fill('fixture-password');
  await host.getByRole('button', { name: '保存会话' }).click();
  await expect(sidebar(page).locator('.profile-row').filter({ hasText: '实验主机' })).toBeVisible();
  await sidebar(page).getByRole('button', { name: '管理 实验主机' }).click();
  await sidebar(page).getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('button', { name: '删除会话', exact: true }).click();
  await expect(sidebar(page).locator('.profile-row').filter({ hasText: '实验主机' })).toHaveCount(0);
  await sidebar(page).getByRole('button', { name: '收起抽屉' }).click();
  await connect(page);
  await page.keyboard.press('Alt+Shift+Equal');
  await expect(pane(page, 2)).toBeVisible();
  await page.getByRole('button', { name: '主机侧栏' }).click();
  await sidebar(page).getByRole('button', { name: '将当前分屏保存为工作区' }).click();
  await sidebar(page).getByRole('textbox', { name: '工作区名称' }).fill('独立工作区');
  await sidebar(page).getByRole('button', { name: '保存', exact: true }).click();
  await shot(page, '17-workspace-drawer');
  await sidebar(page).getByRole('button', { name: '独立工作区', exact: true }).click();
  await expect(page.getByRole('tab', { name: '独立工作区' })).toHaveAttribute('aria-selected', 'true');
  await expect(pane(page, 2)).toBeVisible();
  await page.reload();
  await expect(page.getByText('已恢复上次工作区')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.getByText('SSH 已连接', { exact: true })).toBeVisible();
  const captured = await page.evaluate(() => JSON.stringify(localStorage));
  expect(captured).not.toContain('fixture-password');
});

test('OSC 133 blocks from an isolated shell pin, fold and return to live PTY', async ({ page }) => {
  const script = String.raw`
    marker() { printf '\033]133;%s\007' "$1"; }
    marker A; printf 'ops@loop:~$ '; marker B; printf 'report\r\n'; marker C
    i=1; while [ "$i" -le 55 ]; do printf 'isolated output line %02d\r\n' "$i"; i=$((i+1)); done
    marker 'D;0'
    marker A; printf 'ops@loop:~$ '; marker B; printf 'false\r\n'; marker C
    false; status=$?; marker "D;$status"
    marker A; printf 'ops@loop:~$ '; marker B
  `;
  const windows = process.platform === 'win32';
  const shell = windows ? join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'sh.exe') : '/bin/sh';
  const shellOutput = execFileSync(shell, ['-c', script], {
    env: windows ? { SystemRoot: process.env.SystemRoot } : { PATH: '/usr/bin:/bin' },
    encoding: 'utf8',
    windowsHide: true,
  });
  await fixture(page, { shellOutput });
  await connect(page);
  const screen = pane(page, 1).locator('.xterm-screen');
  await screen.hover();
  await page.mouse.wheel(0, -220);
  const sticky = page.getByLabel('吸顶命令');
  await expect(sticky).toContainText('report');
  await expect(sticky).toContainText('退出码 0');
  await shot(page, '12-command-sticky');
  await sticky.getByRole('button', { name: '查看命令块' }).click();
  const history = page.getByLabel('命令块', { exact: true });
  await expect(history).toContainText('退出码 1');
  await history.getByRole('button', { name: '折叠输出', exact: true }).first().click();
  await expect(history).toContainText('已折叠 55 行输出');
  await expect(history).not.toContainText('isolated output line 01');
  await shot(page, '13-command-folded');
  await history.getByRole('button', { name: '折叠全部输出' }).click();
  await expect(history.getByRole('button', { name: '展开输出', exact: true })).toHaveCount(2);
  await history.getByRole('button', { name: '展开全部输出' }).click();
  await expect(history).toContainText('isolated output line 01');
  await shot(page, '14-command-expanded');
  await history.getByRole('button', { name: '返回终端' }).click();
  await screen.click();
  await page.keyboard.type('ok');
  await expect.poll(async () => (await commands(page, 'ssh_input')).length).toBeGreaterThan(0);
});

for (const theme of ['dark', 'light']) {
  test(`update card capture in ${theme}`, async ({ page }) => {
    await page.addInitScript(theme => localStorage.setItem('terminal.theme', JSON.stringify(theme)), theme);
    await page.clock.install();
    await fixture(page, { updateFailures: true });
    await connect(page);
    await page.clock.fastForward(25_050);
    const card = page.locator('.update-surface');
    const notes = card.getByRole('button', { name: '发行说明' });
    await expect(notes).toHaveAttribute('aria-expanded', 'false');
    await shot(page, `${theme}-default`);
    await notes.click();
    await expect(card.getByRole('listitem')).toHaveCount(3);
    await shot(page, `${theme}-expanded`);
    await notes.click();
    await card.getByRole('button', { name: '下载更新' }).click();
    await page.clock.runFor(700);
    await expect(card.getByRole('progressbar')).toBeVisible();
    await shot(page, `${theme}-downloading`);
  });
}

test('update notes are safe, scroll separately, and the card closes with the keyboard', async ({ page }) => {
  const injection = '<img src=x onerror="document.body.dataset.executed=1">';
  await page.setViewportSize({ width: 310, height: 340 });
  await fixture(page, { releaseNotes: `## 发行标题\n\n说明段落 ${injection}\n\n- ${'g'.repeat(1200)}\n- 第二项\n\n1. [危险链接](javascript:alert(1))\n2. 第二步` });
  const version = page.getByRole('button', { name: '版本 v0.2.5 与更新' });
  await version.click();
  const card = page.locator('.update-surface');
  await expect(card.getByRole('button', { name: '关闭更新' })).toBeFocused();
  await card.getByRole('button', { name: '检查更新' }).click();
  const notes = card.getByRole('button', { name: '发行说明' });
  await expect(notes).toHaveAttribute('aria-expanded', 'false');
  await notes.focus();
  await page.keyboard.press('Enter');
  const region = card.getByRole('region', { name: '发行说明' });
  await expect(region.getByRole('heading', { name: '发行标题' })).toBeVisible();
  await expect(region.getByRole('listitem')).toHaveCount(4);
  await expect(region).toContainText(injection);
  await expect(region.locator('img, a, script')).toHaveCount(0);
  expect(await region.evaluate(el => el.scrollHeight > el.clientHeight && el.scrollWidth <= el.clientWidth)).toBe(true);
  const primary = card.getByRole('button', { name: '下载更新' });
  await expect(primary).toBeInViewport({ ratio: 1 });
  await card.getByRole('button', { name: 'GitHub Releases' }).click();
  expect(await commands(page, 'open_releases')).toHaveLength(1);
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await expect(version).toBeFocused();
  await version.press('Enter');
  await expect(notes).toHaveAttribute('aria-expanded', 'false');
});

test('nonmodal update reminder, snooze, transfer cancellation and separate retries', async ({ page }) => {
  await page.clock.install();
  await fixture(page, { updateFailures: true });
  await connect(page);
  await page.clock.fastForward(25_050);
  const card = page.locator('.update-surface');
  await expect(card).toBeVisible();
  await expect(card.getByRole('heading', { name: '可用更新' })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  expect(await commands(page, 'update_check')).toHaveLength(1);
  await card.getByRole('button', { name: '稍后提醒' }).click();
  await expect(card).toHaveCount(0);
  await expect(page.getByLabel('有可用更新')).toBeVisible();
  await page.clock.fastForward(24 * 60 * 60_000 + 100);
  await expect(card).toBeVisible();
  const details = card;
  const notes = details.getByRole('button', { name: '发行说明' });
  await expect(notes).toHaveAttribute('aria-expanded', 'false');
  await notes.click();
  await expect(details.getByRole('heading', { name: 'Terminal v0.3.0' })).toBeVisible();
  await details.getByRole('button', { name: '下载更新' }).click();
  await page.clock.runFor(500);
  await expect(details.getByRole('progressbar')).toBeVisible();
  await expect(details).toContainText('MB');
  await details.getByRole('button', { name: '在后台继续下载' }).click();
  await expect(details).toHaveCount(0);
  await page.getByRole('button', { name: '高亮', exact: true }).click();
  await page.getByRole('button', { name: '版本 v0.2.5 与更新' }).click();
  await details.getByRole('button', { name: '取消下载' }).click();
  await expect(details.getByRole('button', { name: '下载更新' })).toBeVisible();
  await page.clock.runFor(300);
  await details.getByRole('button', { name: '下载更新' }).click();
  await page.clock.runFor(2200);
  await expect(details).toContainText('网络连接中断');
  await details.getByRole('button', { name: '重试下载' }).click();
  await page.clock.runFor(600);
  await expect(details).toContainText('通过签名校验');
  await expect(details).toContainText('结束当前终端会话');
  await details.getByRole('button', { name: '退出并安装' }).click();
  await page.clock.runFor(400);
  await expect(details).toContainText('安装程序暂时无法启动');
  await details.getByRole('button', { name: '重试安装' }).click();
  await page.clock.runFor(400);
  await expect(details).toContainText('正在启动安装程序');
  expect(await commands(page, 'update_download')).toHaveLength(3);
  expect(await commands(page, 'update_install')).toHaveLength(2);
});

async function openSaved(page: Page, name: string) {
  await page.getByRole('button', { name: '快捷连接', exact: true }).first().click();
  await page.getByRole('dialog', { name: '快捷连接' }).getByRole('button', { name: new RegExp(name) }).click();
}

test('saved password retry offers a confirmation tied to the live connection', async ({ page }) => {
  await fixture(page, { stalePassword: 'prod' });
  const update = pane(page, 1).getByRole('button', { name: '更新密码', exact: true });
  const input = pane(page, 1).getByLabel('密码', { exact: true });
  const closeTab = page.getByRole('button', { name: '关闭 生产网关', exact: true });
  const retry = async () => {
    await openSaved(page, '生产网关');
    await expect(input).toBeVisible();
    await expect(update).toHaveCount(0);
    await input.fill('retry-fixture');
    await input.press('Enter');
    await expect(pane(page, 1).getByRole('status')).toHaveText('已使用新密码连接「生产网关」，是否更新已保存密码？');
    await expect(input).toHaveCount(0);
  };
  await retry();
  await shot(page, 'v022-password-update');
  await pane(page, 1).getByRole('button', { name: '暂不', exact: true }).click();
  await expect(update).toHaveCount(0);
  expect((await commands(page, 'ssh_password_update')).map(call => call.params.save)).toEqual([false]);
  await closeTab.click();

  await retry();
  await pane(page, 1).getByRole('button', { name: '关闭密码更新提示' }).click();
  await expect(update).toHaveCount(0);
  expect((await commands(page, 'ssh_password_update')).map(call => call.params.save)).toEqual([false, false]);
  await closeTab.click();

  await retry();
  await update.click();
  await expect(page.getByText('已更新「生产网关」的密码')).toBeVisible();
  expect((await commands(page, 'ssh_password_update')).map(call => call.params.save)).toEqual([false, false, true]);
  expect(await commands(page, 'save_profile')).toHaveLength(0);
  await closeTab.click();

  await connect(page);
  await expect(update).toHaveCount(0);
  await expect(input).toHaveCount(0);
  await closeTab.click();
  await pane(page, 1).getByRole('button', { name: '临时直连', exact: true }).click();
  const direct = page.getByRole('dialog', { name: '临时直连' });
  await direct.getByLabel('主机', { exact: true }).fill('fixture.example');
  await direct.getByLabel('用户名').fill('fixture');
  await direct.getByRole('button', { name: '连接', exact: true }).click();
  await expect(input).toBeVisible();
  await input.fill('temporary-fixture');
  await input.press('Enter');
  await expect(page.getByText('SSH 已连接', { exact: true })).toBeVisible();
  await expect(update).toHaveCount(0);
  expect(await commands(page, 'save_profile')).toHaveLength(0);
});

test('switching tabs and panes clears password input and pending confirmation', async ({ page }) => {
  await fixture(page, { stalePassword: 'prod', shellOutput: 'fixture ready\r\n' });
  await connect(page, 'API 服务');
  await openSaved(page, '生产网关');
  const input = pane(page, 1).getByLabel('密码', { exact: true });
  await input.fill('discarded-fixture');
  await page.getByRole('tab', { name: 'API 服务', exact: true }).click();
  await page.getByRole('tab', { name: '生产网关', exact: true }).click();
  await expect(input).toHaveValue('');
  const start = (await commands(page, 'ssh_start')).at(-1)?.params.id;
  await expect.poll(async () => (await commands(page, 'ssh_discard_password_updates')).some(call => call.params.id === start)).toBe(true);
  await input.fill('retry-fixture');
  await input.press('Enter');
  await expect(page.getByText('SSH 已连接', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '更新密码', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '关闭 生产网关', exact: true }).click();

  await openSaved(page, '生产网关');
  await input.fill('retry-fixture');
  await input.press('Enter');
  const update = page.getByRole('button', { name: '更新密码', exact: true });
  await expect(update).toBeVisible();
  const offeredConnection = (await commands(page, 'ssh_start')).at(-1)?.params.id;
  await page.getByRole('tab', { name: 'API 服务', exact: true }).click();
  await expect.poll(async () => (await commands(page, 'ssh_discard_password_updates')).some(call => call.params.id === offeredConnection)).toBe(true);
  // Exercise the unread error badge before locating the gateway by its tab name.
  await page.evaluate(() => (window as any).terminalFixture.sendOutput('ERROR synthetic background output\r\n'));
  const backgroundTab = page.getByRole('tab', { selected: false });
  await expect(backgroundTab.locator('.tab-dot')).toHaveCount(1);
  await expect(backgroundTab).toHaveAccessibleName('生产网关');
  await expect(backgroundTab).toHaveAccessibleDescription('有错误');
  const gatewayTab = page.getByRole('tab', { name: '生产网关', exact: true });
  await gatewayTab.click();
  await expect(gatewayTab).toHaveAttribute('aria-selected', 'true');
  await expect(update).toHaveCount(0);
  await page.getByRole('button', { name: '关闭 生产网关', exact: true }).click();

  await openSaved(page, '生产网关');
  await input.fill('retry-fixture');
  await input.press('Enter');
  await expect(update).toBeVisible();
  await page.keyboard.press('Alt+Shift+Equal');
  await pane(page, 2).getByRole('button', { name: '临时直连', exact: true }).focus();
  await expect(update).toHaveCount(0);
  await pane(page, 1).locator('.ph-name').click();
  await expect(update).toHaveCount(0);
  expect(await commands(page, 'ssh_password_update')).toHaveLength(0);
});

test('host sidebar renders compact local launchers including Git Bash and themed session cards', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'userAgent', { value: 'Windows' }));
  await fixture(page);
  const openHosts = page.getByRole('button', { name: '主机侧栏' });
  await openHosts.click();
  const hosts = sidebar(page);
  await hosts.getByRole('button', { name: '固定抽屉' }).click();
  await expect(hosts.getByRole('textbox')).toHaveCount(0);
  const launchers = hosts.getByRole('group', { name: '本地终端' });
  const powershell = launchers.getByRole('button', { name: 'PowerShell' });
  const wsl = launchers.getByRole('button', { name: 'WSL' });
  const gitBash = launchers.getByRole('button', { name: 'Git Bash' });
  await expect(powershell).toHaveCSS('height', '30px');
  const first = (await powershell.boundingBox())!;
  const second = (await wsl.boundingBox())!;
  const third = (await gitBash.boundingBox())!;
  expect(first.y).toBe(second.y);
  expect(second.y).toBe(third.y);
  expect(first.x + first.width).toBeLessThan(second.x);
  expect(second.x + second.width).toBeLessThan(third.x);
  await powershell.click();
  await wsl.click();
  await gitBash.click();
  await expect.poll(async () => (await commands(page, 'local_start')).map(entry => entry.params.shell)).toEqual(['powershell', 'wsl', 'gitBash']);

  const group = hosts.getByRole('button', { name: /^生产环境\s+2$/ });
  const gateway = hosts.getByRole('button', { name: /生产网关 ops/ });
  const selected = hosts.locator('.profile-wrap.selected');
  await expect(group.locator('svg')).toHaveCount(1);
  await gateway.click();
  await expect(selected).toContainText('生产网关');
  await expect(group).toHaveCSS('color', 'rgb(143, 201, 239)');
  await expect(selected).toHaveCSS('background-color', 'rgba(255, 255, 255, 0.09)');
  await shot(page, 'v025-host-sidebar-dark');

  await page.keyboard.press('Control+,');
  const settings = page.getByRole('form', { name: '设置' });
  await settings.getByRole('navigation').getByRole('button', { name: '外观', exact: true }).click();
  await settings.getByRole('button', { name: '浅色', exact: true }).click();
  await settings.getByRole('button', { name: '关闭', exact: true }).click();
  await gateway.click();
  await expect(group).toHaveCSS('color', 'rgb(0, 90, 168)');
  await expect(selected).toHaveCSS('background-color', 'rgba(0, 0, 0, 0.08)');
  await shot(page, 'v025-host-sidebar-light');
  await gateway.press('Enter');
  await expect(page.getByText('SSH 已连接', { exact: true })).toBeVisible();
});

test('Git Bash starts from title-bar quick connect, the new menu and the command palette', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'userAgent', { value: 'Windows' }));
  await fixture(page);
  const newTab = page.locator('.newtab');
  const activeTab = page.getByRole('tab', { name: 'Git Bash', exact: true, selected: true });

  await newTab.getByRole('button', { name: '快捷连接' }).click();
  await page.getByRole('dialog', { name: '快捷连接' }).getByRole('button', { name: /Git Bash/ }).click();
  await expect(activeTab).toBeVisible();
  await expect(page.getByText('本地 · Git Bash', { exact: true })).toBeVisible();
  await expect.poll(async () => (await commands(page, 'local_start')).length).toBe(1);

  await newTab.getByRole('button', { name: '新建菜单' }).click();
  const menu = page.locator('.fly');
  await expect(menu.getByRole('button', { name: 'PowerShell', exact: true })).toBeVisible();
  await expect(menu.getByRole('button', { name: 'WSL', exact: true })).toBeVisible();
  await menu.getByRole('button', { name: 'Git Bash', exact: true }).click();
  await expect.poll(async () => (await commands(page, 'local_start')).length).toBe(2);

  await page.keyboard.press('Control+Shift+P');
  const palette = page.getByRole('dialog', { name: '命令面板' });
  const query = palette.getByRole('textbox', { name: '输入命令或连接地址' });
  await query.fill('Git CLI');
  await expect(palette.getByRole('button', { name: /Git Bash/ })).toBeVisible();
  await query.press('Enter');
  await expect(activeTab).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Git Bash', exact: true })).toHaveCount(3);
  await expect.poll(async () => (await commands(page, 'local_start')).map(entry => entry.params.shell)).toEqual(['gitBash', 'gitBash', 'gitBash']);
});

test('Git Bash default selection and local session survive reload', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'userAgent', { value: 'Windows' }));
  await fixture(page);
  await page.keyboard.press('Control+,');
  const settings = page.getByRole('form', { name: '设置' });
  await settings.getByRole('button', { name: '外观', exact: true }).click();
  const select = settings.getByRole('combobox', { name: '默认本地 Shell' });
  await expect(select).toHaveValue('powershell');
  await select.selectOption({ label: 'Git Bash' });
  await settings.getByRole('button', { name: '保存设置' }).click();
  await expect(settings).toBeHidden();

  await page.reload();
  const newTab = page.locator('.newtab');
  await newTab.getByRole('button', { name: '新建菜单' }).click();
  await page.locator('.fly').getByRole('button', { name: '新建本地终端', exact: true }).click();
  const tab = page.getByRole('tab', { name: 'Git Bash', exact: true, selected: true });
  await expect(tab).toBeVisible();
  await expect(page.getByText('本地 · Git Bash', { exact: true })).toBeVisible();
  await expect.poll(async () => (await commands(page, 'local_start')).map(entry => entry.params.shell)).toEqual(['gitBash']);

  await page.reload();
  await expect(tab).toBeVisible();
  await page.getByRole('button', { name: '重新连接全部' }).click();
  await expect(page.getByText('本地 · Git Bash', { exact: true })).toBeVisible();
  await expect.poll(async () => (await commands(page, 'local_start')).map(entry => entry.params.shell)).toEqual(['gitBash']);
});

test('Git Bash shows the native error when Git for Windows is missing', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'userAgent', { value: 'Windows' }));
  await fixture(page, { gitBashUnavailable: true });
  await page.locator('.newtab').getByRole('button', { name: '新建菜单' }).click();
  await page.locator('.fly').getByRole('button', { name: 'Git Bash', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'Git Bash', exact: true })).toHaveAccessibleDescription('已断开');
  await expect(pane(page, 1).getByRole('status')).toContainText('找不到 Git Bash（bash.exe）。请安装 Git for Windows');
  await expect(page.getByText('本地 · Git Bash 已断开', { exact: true })).toBeVisible();
});

test('host sidebar collapses and expands named and ungrouped sessions across reloads', async ({ page }) => {
  const profile: Profile = {
    id: 'production', name: '生产主机', group: ' 生产 ', host: 'production.example',
    username: 'ops', port: 22, auth: 'password', keyPath: '', hasSecret: true,
  };
  await fixture(page, { profiles: [
    profile,
    { ...profile, id: 'ungrouped', name: '独立主机', group: '', host: 'standalone.example' },
    { ...profile, id: 'development', name: '开发主机', group: '开发', host: 'development.example' },
    { ...profile, id: 'legacy-ungrouped', name: '旧版独立主机', group: ' 未分组 ', host: 'legacy.example' },
  ] });
  const openHosts = page.getByRole('button', { name: '主机侧栏' });
  await openHosts.click();
  const hosts = sidebar(page);
  const collapseAll = hosts.getByRole('button', { name: '全部折叠', exact: true });
  const expandAll = hosts.getByRole('button', { name: '全部展开', exact: true });
  const workspaces = hosts.getByRole('button', { name: /^工作区\s+0$/ });
  const groups = hosts.locator('.group-label');
  const rows = hosts.locator('.profile-row');

  await expect(rows).toHaveCount(4);
  await expect(groups.locator('.group-title')).toHaveText(['生产', '未分组', '开发']);
  const ungrouped = hosts.getByRole('button', { name: /^未分组\s+2$/ });
  await ungrouped.click({ button: 'right' });
  await expect(hosts.getByRole('menu', { name: '管理分组 未分组' })).toHaveCount(0);
  await ungrouped.click();
  await expect(rows).toHaveCount(2);
  await expect(collapseAll).toBeVisible();
  await collapseAll.click();
  await expect(rows).toHaveCount(0);
  await expect(hosts.locator('.group-label[aria-expanded=false]')).toHaveCount(3);
  await expect(workspaces).toHaveAttribute('aria-expanded', 'true');
  await expect(expandAll).toBeVisible();

  await page.reload();
  await openHosts.click();
  await expect(expandAll).toBeVisible();
  await expandAll.press('Enter');
  await expect(rows).toHaveCount(4);
  await expect(hosts.locator('.group-label[aria-expanded=true]')).toHaveCount(3);
  await expect(collapseAll).toBeVisible();
  await page.reload();
  await openHosts.click();
  await expect(rows).toHaveCount(4);
  await expect(groups).toHaveCount(3);
  await expect(collapseAll).toBeVisible();
});

test('an empty host sidebar opens the background menu without group folding controls', async ({ page }) => {
  await fixture(page, { profiles: [] });
  await page.getByRole('button', { name: '主机侧栏' }).click();
  const hosts = sidebar(page);
  const empty = hosts.getByText('还没有保存的会话');
  const menu = page.getByRole('menu', { name: '主机侧栏背景' });
  await expect(empty).toBeVisible();
  await expect(hosts.getByRole('group', { name: '本地终端' })).toBeVisible();
  await expect(hosts.getByRole('button', { name: /^全部(折叠|展开)$/ })).toHaveCount(0);
  await hosts.getByRole('button', { name: '新建主机', exact: true }).click({ button: 'right' });
  await expect(menu).toBeHidden();

  await empty.click({ button: 'right' });
  await expect(menu.getByRole('menuitem', { name: '新建分组' })).toBeVisible();
  await menu.getByRole('menuitem', { name: '新建主机' }).click();
  const add = page.getByRole('dialog', { name: '新建会话' });
  await expect(add.getByLabel('会话名称')).toBeFocused();
  await expect(add.getByRole('combobox', { name: '分组' })).toHaveValue('');
});

test('host sidebar background and toolbar create standalone groups that survive reload', async ({ page }) => {
  await fixture(page);
  const openHosts = page.getByRole('button', { name: '主机侧栏' });
  await openHosts.click();
  const hosts = sidebar(page);
  await hosts.getByRole('button', { name: '固定抽屉' }).click();
  const list = hosts.locator('.sidebar-list');
  const cards = list.locator('.session-group');
  await expect(cards).toHaveCount(2);
  const first = (await cards.first().boundingBox())!;
  const second = (await cards.last().boundingBox())!;
  const menu = page.getByRole('menu', { name: '主机侧栏背景' });

  await page.mouse.click(first.x + 2, first.y + first.height / 2, { button: 'right' });
  await expect(menu).toBeHidden();
  const firstBottom = first.y + first.height;
  expect(second.y).toBeGreaterThan(firstBottom);
  await page.mouse.click(first.x + first.width / 2, (firstBottom + second.y) / 2, { button: 'right' });
  await expect(menu.getByRole('menuitem', { name: '新建分组' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(hosts).toBeVisible();

  const listBounds = (await list.boundingBox())!;
  const workspace = (await hosts.getByRole('button', { name: /^工作区\s+0$/ }).boundingBox())!;
  const bottom = listBounds.y + listBounds.height - 20;
  expect(bottom).toBeGreaterThan(workspace.y + workspace.height);
  await page.mouse.click(listBounds.x + listBounds.width / 2, bottom, { button: 'right' });
  const newGroup = menu.getByRole('menuitem', { name: '新建分组' });
  await expect(newGroup).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: '新建主机' })).toBeVisible();
  await newGroup.click({ button: 'right' });
  await expect(newGroup).toBeVisible();
  await newGroup.click();

  const group = hosts.getByRole('textbox', { name: '组名' });
  await expect(group).toBeFocused();
  await group.fill('  临时分组  ');
  await group.press('Enter');
  const created = hosts.getByRole('button', { name: /^临时分组\s+0$/ });
  await expect(created).toBeVisible();
  await expect(hosts.getByText('暂无会话', { exact: true })).toBeVisible();

  const toolbar = hosts.getByRole('button', { name: '新建分组', exact: true });
  await toolbar.click();
  await expect(group).toBeFocused();
  await group.fill('取消的分组');
  await group.press('Escape');
  await expect(group).toBeHidden();
  await expect(hosts).toBeVisible();
  await toolbar.click();
  for (const [name, error] of [['   ', '请输入组名'], [' 未分组 ', '不能使用「未分组」'], [' 生产环境 ', '分组名称已存在'], [' 临时分组 ', '分组名称已存在']]) {
    await group.fill(name);
    await group.press('Enter');
    await expect(hosts.getByRole('alert')).toContainText(error);
  }
  await group.fill('工具栏分组');
  await hosts.getByRole('button', { name: '创建分组' }).click();
  const secondGroup = hosts.getByRole('button', { name: /^工具栏分组\s+0$/ });
  await expect(secondGroup).toBeVisible();
  await expect(page.getByRole('dialog', { name: '新建会话' })).toHaveCount(0);
  expect(await commands(page, 'save_profile')).toHaveLength(0);
  await created.click();

  await page.reload();
  await openHosts.click();
  await expect(cards.locator('.group-title')).toHaveText(['生产环境', '开发与测试', '临时分组', '工具栏分组']);
  await expect(created).toHaveAttribute('aria-expanded', 'false');
  await expect(secondGroup).toHaveAttribute('aria-expanded', 'true');
  await hosts.getByRole('button', { name: '全部折叠' }).click();
  await expect(hosts.locator('.group-label[aria-expanded=false]')).toHaveCount(4);
  await hosts.getByRole('button', { name: '全部展开' }).click();
  await expect(hosts.locator('.group-label[aria-expanded=true]')).toHaveCount(4);
});

test('saved group combobox and both group session creation entry points', async ({ page }) => {
  await fixture(page);
  await page.getByRole('button', { name: '主机侧栏' }).click();
  const hosts = sidebar(page);
  const production = hosts.getByRole('button', { name: /^生产环境\s+\d+$/ });
  const development = hosts.getByRole('button', { name: /^开发与测试\s+\d+$/ });
  await expect(hosts.getByRole('button', { name: /^新建会话到「/ })).toHaveCount(2);
  await production.click();
  await hosts.getByRole('button', { name: '新建会话到「生产环境」' }).press('Enter');
  const add = page.getByRole('dialog', { name: '新建会话' });
  const group = add.getByRole('combobox', { name: '分组' });
  const choices = add.getByRole('listbox', { name: '已有分组' });
  await expect(add.getByLabel('会话名称')).toBeFocused();
  await expect(group).toHaveValue('生产环境');
  await group.click();
  await expect(choices.getByRole('option')).toHaveCount(2);
  await choices.getByRole('option', { name: '开发与测试' }).click();
  await expect(group).toHaveValue('开发与测试');
  await group.fill('生产');
  await expect(choices.getByRole('option')).toHaveCount(1);
  await shot(page, 'v022-group-combobox');
  await group.press('ArrowDown');
  await expect(group).toHaveAttribute('aria-activedescendant', /option-0$/);
  await group.press('Enter');
  await expect(group).toHaveValue('生产环境');
  await add.getByRole('button', { name: '取消' }).click();
  await expect(production).toHaveAttribute('aria-expanded', 'false');

  await development.click({ button: 'right' });
  const menu = hosts.getByRole('menu', { name: '管理分组 开发与测试' });
  const backgroundMenu = page.getByRole('menu', { name: '主机侧栏背景' });
  await expect(menu.getByRole('menuitem', { name: '折叠分组' })).toBeVisible();
  await expect(backgroundMenu).toBeHidden();
  await menu.getByRole('menuitem', { name: '折叠分组' }).click({ button: 'right' });
  await expect(menu).toBeVisible();
  await expect(backgroundMenu).toBeHidden();
  await shot(page, 'v022-group-menu');
  await menu.getByRole('menuitem', { name: '新建会话到此分组' }).click();
  await expect(add.getByLabel('会话名称')).toBeFocused();
  await expect(group).toHaveValue('开发与测试');
  await add.getByLabel('会话名称').fill('新增节点');
  await add.getByLabel('主机', { exact: true }).fill('group-fixture.example');
  await add.getByLabel('用户名').fill('fixture');
  await add.getByRole('button', { name: '保存会话' }).click();
  await expect(hosts.getByRole('button', { name: /新增节点 fixture/ })).toBeVisible();
  await hosts.getByRole('button', { name: /新增节点 fixture/ }).click({ button: 'right' });
  await expect(backgroundMenu).toBeHidden();
  const editAction = hosts.getByRole('button', { name: '编辑', exact: true });
  await expect(editAction).toBeVisible();
  const manageHost = hosts.getByRole('button', { name: '管理 新增节点' });
  await manageHost.click();
  await expect(editAction).toBeHidden();
  await manageHost.click();
  await editAction.click();
  const edit = page.getByRole('dialog', { name: '编辑会话' });
  await edit.getByRole('combobox', { name: '分组' }).fill('  全新分组  ');
  await edit.getByRole('button', { name: '保存会话' }).click();
  await expect(hosts.getByRole('button', { name: /^全新分组\s+1$/ })).toBeVisible();
  expect((await commands(page, 'save_profile')).at(-1)?.params.profile.group).toBe('全新分组');

  await development.press('Shift+F10');
  await menu.getByRole('menuitem', { name: '折叠分组' }).press('Enter');
  await expect(development).toHaveAttribute('aria-expanded', 'false');
  await development.press('Shift+F10');
  await menu.getByRole('menuitem', { name: '展开分组' }).click();
  await expect(development).toHaveAttribute('aria-expanded', 'true');
});

test('standalone empty groups are selectable when creating and editing sessions', async ({ page }) => {
  await fixture(page, { profiles: [] });
  await page.getByRole('button', { name: '主机侧栏' }).click();
  const hosts = sidebar(page);
  for (const name of ['候选甲', '候选乙']) {
    await hosts.getByRole('button', { name: '新建分组', exact: true }).click();
    const input = hosts.getByRole('textbox', { name: '组名' });
    await input.fill(name);
    await input.press('Enter');
    await expect(hosts.getByRole('button', { name: `${name} 0` })).toBeVisible();
  }
  const first = hosts.locator('.session-group').filter({ hasText: '候选甲' });
  const second = hosts.locator('.session-group').filter({ hasText: '候选乙' });
  await first.getByRole('button', { name: '新建会话到此分组', exact: true }).click();
  const add = page.getByRole('dialog', { name: '新建会话' });
  const group = add.getByRole('combobox', { name: '分组' });
  await expect(group).toHaveValue('候选甲');
  await group.click();
  await expect(add.getByRole('option').filter({ hasText: '候选' })).toHaveText(['候选甲', '候选乙']);
  await add.getByRole('option', { name: '候选乙' }).click();
  await add.getByLabel('会话名称').fill('候选主机');
  await add.getByLabel('主机', { exact: true }).fill('group-choice.example');
  await add.getByLabel('用户名').fill('fixture');
  await add.getByRole('button', { name: '保存会话' }).click();
  const host = second.getByRole('button', { name: /候选主机 fixture/ });
  await host.click({ button: 'right' });
  await second.getByRole('button', { name: '编辑', exact: true }).click();
  const edit = page.getByRole('dialog', { name: '编辑会话' });
  await edit.getByRole('combobox', { name: '分组' }).click();
  await edit.getByRole('option', { name: '候选甲' }).click();
  await edit.getByRole('button', { name: '保存会话' }).click();
  await expect(first.getByRole('button', { name: /候选主机 fixture/ })).toBeVisible();
  await expect(second.getByRole('button', { name: '候选乙 0' })).toBeVisible();
});

test('sidebar group drops move saved metadata and keep terminal drag targets independent', async ({ page }) => {
  await fixture(page);
  await connect(page);
  await page.getByRole('button', { name: '主机侧栏' }).click();
  const hosts = sidebar(page);
  const group = (name: string) => hosts.locator('.session-group').filter({ has: page.getByRole('button', { name: new RegExp(`^${name}\\s+\\d+$`) }) });
  const production = group('生产环境');
  const development = group('开发与测试');
  const empty = group('拖拽目标');
  const header = (parent: Locator) => parent.locator('.group-label');
  const gateway = (parent: Locator) => parent.getByRole('button', { name: /生产网关 ops/ });
  const api = (parent: Locator) => parent.getByRole('button', { name: /API 服务 deploy/ });
  const logs = development.getByRole('button', { name: /日志节点 ops/ });
  await hosts.getByRole('button', { name: '新建分组', exact: true }).click();
  const groupName = hosts.getByRole('textbox', { name: '组名' });
  await groupName.fill('拖拽目标');
  await groupName.press('Enter');
  await expect(header(empty)).toHaveText('拖拽目标0');
  await header(development).click();

  const source = (await gateway(production).boundingBox())!;
  const target = (await header(development).boundingBox())!;
  const terminal = (await pane(page, 1).boundingBox())!;
  await page.mouse.move(source.x + 50, source.y + source.height / 2);
  await page.mouse.down();
  await page.mouse.move(terminal.x + terminal.width - 15, terminal.y + terminal.height / 2, { steps: 12 });
  await expect(page.getByText('向右分屏', { exact: true })).toBeVisible();
  await page.mouse.move(target.x + 60, target.y + target.height / 2, { steps: 12 });
  await page.mouse.move(target.x + 61, target.y + target.height / 2);
  await expect(development).toHaveClass(/group-drop/);
  await expect(production).not.toHaveClass(/group-drop/);
  await expect(page.locator('.drop-box')).toHaveCount(0);
  await shot(page, 'v022-group-drop');
  await page.mouse.up();
  await expect(page.getByText('已将「生产网关」移至「开发与测试」')).toBeVisible();
  await expect(header(development)).toHaveAttribute('aria-expanded', 'true');
  await expect(gateway(development)).toBeVisible();
  await expect(gateway(production)).toHaveCount(0);
  await expect(hosts.locator('.group-drop')).toHaveCount(0);
  await expect(page.getByText('SSH 已连接', { exact: true })).toBeVisible();
  expect(await commands(page, 'ssh_close')).toHaveLength(0);
  expect(await commands(page, 'ssh_start')).toHaveLength(1);

  // A failed transaction keeps the session in its original group.
  await page.evaluate(() => { (window as any).terminalFixture.failMove = true; });
  await api(production).dragTo(logs);
  await expect(page.getByText(/移动会话失败/)).toBeVisible();
  await expect(api(production)).toBeVisible();
  await expect(api(development)).toHaveCount(0);
  await expect(hosts.locator('.group-drop')).toHaveCount(0);
  await page.evaluate(() => { (window as any).terminalFixture.failMove = false; });

  const cancelled = await page.evaluateHandle(() => new DataTransfer());
  await api(production).dispatchEvent('dragstart', { dataTransfer: cancelled });
  await logs.dispatchEvent('dragover', { dataTransfer: cancelled });
  await expect(development).toHaveClass(/group-drop/);
  await api(production).dispatchEvent('dragend', { dataTransfer: cancelled });
  await expect(hosts.locator('.group-drop')).toHaveCount(0);
  expect(await commands(page, 'move_profile')).toHaveLength(2);

  await api(production).dragTo(header(empty));
  await expect(api(empty)).toBeVisible();
  await expect(header(production)).toHaveText('生产环境0');
  await gateway(development).dragTo(logs);
  expect(await commands(page, 'move_profile')).toHaveLength(3);
  expect(await commands(page, 'save_profile')).toHaveLength(0);
  await page.reload();
  await page.getByRole('button', { name: '主机侧栏' }).click();
  await expect(gateway(development)).toBeVisible();
  await expect(api(empty)).toBeVisible();
  await expect(header(production)).toHaveText('生产环境0');

  const transfer = await page.evaluateHandle(() => new DataTransfer());
  await api(empty).dispatchEvent('dragstart', { dataTransfer: transfer });
  await page.locator('.titlebar').dispatchEvent('dragover', { dataTransfer: transfer });
  await expect(page.getByText('松开以打开独立标签页')).toBeVisible();
  await page.locator('.titlebar').dispatchEvent('drop', { dataTransfer: transfer });
  await expect(page.getByRole('tab', { name: 'API 服务' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.tab-drop-hint')).toBeHidden();
  expect(await commands(page, 'move_profile')).toHaveLength(0);
});

test('standalone group rename and delete preserve members and folded state', async ({ page }) => {
  await fixture(page);
  const openHosts = page.getByRole('button', { name: '主机侧栏' });
  await openHosts.click();
  const hosts = sidebar(page);
  const production = hosts.getByRole('button', { name: /^生产环境\s+2$/ });
  await production.click();
  await production.click({ button: 'right' });
  await hosts.getByRole('menuitem', { name: '重命名分组' }).click();
  const name = hosts.getByRole('textbox', { name: '组名' });
  await expect(name).toBeFocused();
  await expect(name).toHaveValue('生产环境');
  await name.fill('开发与测试');
  await name.press('Enter');
  await expect(hosts.getByRole('alert')).toContainText('分组名称已存在');
  await page.evaluate(() => { (window as any).terminalFixture.failGroupEdit = true; });
  await name.fill('正式环境');
  await name.press('Enter');
  await expect(hosts.getByRole('alert')).toContainText('保存分组失败');
  await expect(production).toHaveAttribute('aria-expanded', 'false');
  await page.evaluate(() => { (window as any).terminalFixture.failGroupEdit = false; });
  await name.evaluate(input => {
    const form = (input as HTMLInputElement).form!;
    form.requestSubmit();
    form.requestSubmit();
  });
  const renamed = hosts.getByRole('button', { name: /^正式环境\s+2$/ });
  await expect(renamed).toHaveAttribute('aria-expanded', 'false');
  await expect(production).toHaveCount(0);
  expect(await commands(page, 'edit_group')).toHaveLength(3);
  expect(await commands(page, 'save_profile')).toHaveLength(0);

  await renamed.click({ button: 'right' });
  await hosts.getByRole('menuitem', { name: '删除分组' }).click();
  await expect(page.getByRole('status').filter({ hasText: '请先将会话移到其他分组或未分组' })).toBeVisible();
  await expect(renamed).toBeVisible();
  expect(await commands(page, 'delete_profile')).toHaveLength(0);
  await page.reload();
  await openHosts.click();
  await expect(hosts.locator('.group-title')).toHaveText(['正式环境', '开发与测试']);
  await expect(renamed).toHaveAttribute('aria-expanded', 'false');
  await renamed.click();
  const renamedGroup = hosts.locator('.session-group').filter({ has: page.getByRole('button', { name: /^正式环境\s+2$/ }) });
  await expect(renamedGroup.getByRole('button', { name: /生产网关 ops/ })).toBeVisible();
  await expect(renamedGroup.getByRole('button', { name: /API 服务 deploy/ })).toBeVisible();
  await renamedGroup.getByRole('button', { name: /生产网关 ops/ }).click({ button: 'right' });
  await renamedGroup.getByRole('button', { name: '编辑', exact: true }).click();
  const edit = page.getByRole('dialog', { name: '编辑会话' });
  await expect(edit.getByRole('combobox', { name: '分组' })).toHaveValue('正式环境');
  await expect(edit.getByLabel('已保存凭据')).toHaveValue('keep');
  await edit.getByRole('combobox', { name: '分组' }).fill('');
  await edit.getByRole('button', { name: '保存会话' }).click();
  await expect(hosts.getByRole('button', { name: /^未分组\s+1$/ })).toBeVisible();

  await hosts.getByRole('button', { name: /API 服务 deploy/ }).click({ button: 'right' });
  await hosts.getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog', { name: '删除会话' }).getByRole('button', { name: '删除会话' }).click();
  const emptied = hosts.getByRole('button', { name: /^正式环境\s+0$/ });
  await expect(emptied).toBeVisible();
  await page.reload();
  await openHosts.click();
  await expect(emptied).toBeVisible();
  await emptied.click({ button: 'right' });
  await hosts.getByRole('menuitem', { name: '删除分组' }).click();
  await expect(emptied).toHaveCount(0);
  expect(await commands(page, 'delete_profile')).toHaveLength(0);
  await page.reload();
  await openHosts.click();
  await expect(emptied).toHaveCount(0);
  await expect(hosts.getByRole('button', { name: /生产网关 ops/ })).toBeVisible();
});
