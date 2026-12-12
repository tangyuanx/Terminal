import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { fixture } from './fixture';

const pane = (page: Page, index: number) => page.getByRole('region', { name: `窗格 ${index}`, exact: true });
const sidebar = (page: Page) => page.getByRole('complementary', { name: '会话管理栏' });
const commands = (page: Page, command: string) => page.evaluate(cmd =>
  (window as any).terminalFixture.calls.filter((entry: { cmd: string }) => entry.cmd === cmd), command);

async function shot(page: Page, name: string, connected: number[] = []) {
  const destination = process.env.TERMINAL_CAPTURE;
  if (!destination && !connected.length) return;
  const regions = await Promise.all(connected.map(async index => {
    return (await pane(page, index).locator('.terminal-host').boundingBox())!;
  }));
  let capture: Buffer | undefined;
  if (connected.length) await expect.poll(async () => {
    const frame = await page.screenshot({ animations: 'disabled', caret: 'hide' });
    const ready = await page.evaluate(async ({ png, regions }) => {
      const image = await createImageBitmap(new Blob([Uint8Array.from(atob(png), c => c.charCodeAt(0))]));
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0);
      image.close();
      return regions.every(({ x, y, width, height }) => {
        const { data } = context.getImageData(x + 5, y + 5, width - 10, height - 10);
        let foreground = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i] > 140 && data[i + 1] > 140 && data[i + 2] > 140) foreground += 1;
        }
        return foreground > 250;
      });
    }, { png: frame.toString('base64'), regions });
    if (ready) capture = frame;
    return ready;
  }).toBe(true);
  if (destination) {
    await mkdir(destination, { recursive: true });
    const frame = capture ?? await page.screenshot({ animations: 'disabled', caret: 'hide' });
    await writeFile(`${destination}/${name}.png`, frame);
  }
}

test('split geometry, hidden sessions, tabs, terminal search and broadcast', async ({ page }) => {
  await fixture(page);
  await expect(pane(page, 1)).toContainText('连接到 SSH 主机');
  await shot(page, '01-empty');
  await sidebar(page).getByRole('button', { name: /生产网关 ops/ }).dblclick();
  await expect(pane(page, 1)).toContainText('已连接');
  await expect(pane(page, 1).locator('.xterm-screen')).toBeVisible();
  await shot(page, '02-terminal', [1]);

  await page.keyboard.press('Control+Shift+Digit2');
  await expect(pane(page, 2)).toContainText('克隆当前连接');
  await pane(page, 2).getByRole('button', { name: '选择会话' }).click();
  const quick = page.getByRole('dialog', { name: '快捷连接' });
  await quick.getByRole('textbox').fill('a02');
  await quick.getByRole('button', { name: /API 服务/ }).click();
  await expect(pane(page, 2)).toContainText('API 服务');
  await expect(pane(page, 2)).toContainText('已连接');
  const divider = page.getByRole('separator', { name: '左右分屏分割线' });
  const bounds = (await divider.boundingBox())!;
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 65, bounds.y + bounds.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => divider.getAttribute('aria-valuenow')).not.toBe('50');
  await expect.poll(async () => (await commands(page, 'ssh_resize')).length).toBeGreaterThan(2);
  await shot(page, '03-two-panes', [1, 2]);

  await page.getByRole('button', { name: '四分屏' }).click();
  await pane(page, 3).getByRole('button', { name: '克隆当前连接' }).click();
  await expect(pane(page, 3)).toContainText('已连接');
  await expect(pane(page, 4)).toContainText('空窗格');
  await shot(page, '04-four-panes', [1, 2, 3]);
  await page.keyboard.press('Control+Shift+Digit3');
  await expect(page.getByRole('separator', { name: '上下分屏分割线' })).toBeVisible();
  await expect(pane(page, 3)).toHaveCount(0);
  await page.getByRole('button', { name: '四分屏' }).click();
  await expect(pane(page, 3)).toContainText('已连接');
  expect(await commands(page, 'ssh_close')).toHaveLength(0);
  expect(await commands(page, 'ssh_start')).toHaveLength(3);

  await pane(page, 1).getByRole('button', { name: '搜索终端' }).click();
  await pane(page, 1).getByRole('textbox', { name: '终端搜索内容' }).fill('not-present');
  await expect(pane(page, 1)).toContainText('无匹配');
  await pane(page, 1).getByRole('textbox', { name: '终端搜索内容' }).fill('worker');
  await expect(pane(page, 1).getByText('无匹配')).toHaveCount(0);
  await pane(page, 1).getByRole('button', { name: '关闭搜索' }).click();

  await page.getByRole('button', { name: '广播关闭' }).click();
  await expect(page.getByText('当前标签页正在广播。', { exact: false })).toBeVisible();
  await pane(page, 1).locator('.xterm-screen').click({ position: { x: 120, y: 30 } });
  await page.keyboard.type('x');
  await expect.poll(async () => (await commands(page, 'ssh_input')).length).toBe(3);
  await page.getByRole('button', { name: '新建标签页' }).click();
  await expect(page.getByRole('button', { name: '广播关闭' })).toBeVisible();
  await expect(pane(page, 1)).toContainText('空窗格');
  await page.getByRole('tab', { name: '工作区 1' }).click();
  await expect(pane(page, 3)).toContainText('已连接');
  await pane(page, 3).getByRole('button', { name: '关闭窗格连接' }).click();
  await expect(pane(page, 3)).toContainText('空窗格');
  await expect.poll(async () => (await commands(page, 'ssh_close')).length).toBe(1);
  await page.getByRole('button', { name: '折叠会话管理栏' }).click();
  await expect(sidebar(page)).toHaveCount(0);
});

test('session management, host confirmation, direct connection and rule settings', async ({ page }) => {
  await page.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...options: unknown[]) {
      return type === 'webgl2' ? null : Reflect.apply(getContext, this, [type, ...options]);
    } as typeof getContext;
  });
  await fixture(page, { hostKey: true, unavailable: true });
  await sidebar(page).getByRole('textbox').fill('api02');
  await expect(sidebar(page).getByRole('button', { name: /API 服务 deploy/ })).toBeVisible();
  await expect(sidebar(page).getByRole('button', { name: /生产网关 ops/ })).toHaveCount(0);
  await page.getByRole('button', { name: '清空筛选' }).click();
  await page.getByRole('button', { name: '新建会话' }).click();
  let dialog = page.getByRole('dialog');
  await dialog.getByLabel('会话名称').fill('实验主机');
  await dialog.getByLabel('分组').fill('实验室');
  await dialog.getByLabel('主机', { exact: true }).fill('lab.example');
  await dialog.getByLabel('用户名').fill('lab');
  await dialog.getByLabel('密码', { exact: true }).fill('fixture-password');
  await dialog.getByRole('button', { name: '保存会话' }).click();
  await sidebar(page).getByRole('button', { name: /实验主机 lab/ }).dblclick();
  await expect(pane(page, 1)).toContainText('SHA256:fixtureFingerprintForHeadlessTest');
  await pane(page, 1).getByRole('button', { name: '信任并连接' }).click();
  await expect(pane(page, 1)).toContainText('已连接');
  await expect(pane(page, 1).locator('.xterm-rows')).toContainText('accepted authentication');
  await pane(page, 1).locator('.xterm-screen').click({ button: 'right', position: { x: 100, y: 45 } });
  await expect.poll(async () => (await commands(page, 'clipboard_read')).length).toBe(1);
  await expect.poll(async () => (await commands(page, 'ssh_input')).length).toBe(1);
  await page.keyboard.insertText('终端');
  await expect.poll(async () => (await commands(page, 'ssh_input')).length).toBe(2);
  expect((await commands(page, 'ssh_input')).at(-1).params.bytes).toEqual([...Buffer.from('终端')]);
  await pane(page, 1).getByRole('button', { name: '重新连接' }).click();
  await pane(page, 1).getByRole('button', { name: '信任并连接' }).click();
  await expect(pane(page, 1).locator('.xterm-rows')).toContainText('accepted authentication');
  await expect(pane(page, 1).locator('.xterm-rows')).not.toContainText('终端');
  await page.getByRole('button', { name: '管理 实验主机' }).click();
  await page.getByRole('button', { name: '复制', exact: true }).click();
  await page.getByRole('button', { name: '保存会话' }).click();
  await expect(sidebar(page).getByText('实验主机 副本', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '管理 实验主机 副本' }).click();
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByLabel('已保存凭据').selectOption('clear');
  await page.getByRole('button', { name: '保存会话' }).click();
  await page.getByRole('button', { name: '管理 实验主机 副本' }).click();
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('button', { name: '删除会话', exact: true }).click();
  await expect(sidebar(page).getByText('实验主机 副本', { exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: '打开设置' }).click();
  dialog = page.getByRole('dialog', { name: '设置' });
  await dialog.getByRole('button', { name: 'ANSI 高亮' }).click();
  await shot(page, '05-highlight-settings');
  await dialog.getByRole('button', { name: '添加规则' }).click();
  await dialog.getByLabel('匹配内容 5').fill('http [45][0-9]{2}');
  await dialog.getByLabel('匹配类型 5').selectOption('regex');
  await dialog.getByLabel('着色范围 5').selectOption('line');
  await dialog.getByRole('button', { name: '上移规则 5' }).click();
  await expect(dialog.getByLabel('匹配内容 4')).toHaveValue('http [45][0-9]{2}');
  await dialog.getByLabel('启用规则 4').uncheck();
  await dialog.getByRole('button', { name: '保存设置' }).click();
  await expect.poll(async () => (await commands(page, 'save_settings')).length).toBe(1);

  await page.getByRole('button', { name: '上下分屏' }).click();
  await pane(page, 2).getByRole('button', { name: '临时直连' }).click();
  dialog = page.getByRole('dialog', { name: '临时直连' });
  await dialog.getByLabel('主机', { exact: true }).fill('direct.example');
  await dialog.getByLabel('用户名').fill('user');
  await dialog.getByLabel('认证方式').selectOption('key');
  await dialog.getByLabel('私钥文件').fill('/fixture/ssh/key');
  await dialog.getByLabel('私钥口令（可选）').fill('fixture-passphrase');
  await dialog.getByRole('button', { name: '连接', exact: true }).click();
  await pane(page, 2).getByRole('button', { name: '拒绝连接' }).click();
  await expect(pane(page, 2)).toContainText('连接失败');
  const start = (await commands(page, 'ssh_start')).at(-1).params;
  expect(start.connection).toMatchObject({ host: 'direct.example', auth: 'key', port: 22 });
  expect(start.secret).toBe('fixture-passphrase');
  await page.getByRole('button', { name: '版本 v0.1.0 与更新' }).click();
  await expect(page.getByRole('complementary', { name: '更新详情' })).toContainText('缺少签名公钥');
  await expect(page.getByRole('button', { name: '检查更新' })).toHaveCount(0);
  await page.getByRole('button', { name: 'GitHub Releases' }).click();
  expect(await commands(page, 'open_releases')).toHaveLength(1);
});

test('nonmodal update reminder, snooze, transfer cancellation and separate retries', async ({ page }) => {
  await page.clock.install();
  await fixture(page, { updateFailures: true });
  await sidebar(page).getByRole('button', { name: /生产网关 ops/ }).dblclick();
  await expect(pane(page, 1)).toContainText('已连接');
  await page.clock.fastForward(25_050);
  let card = page.getByRole('complementary', { name: '更新提醒' });
  await expect(card).toBeVisible();
  await shot(page, '06-update-reminder');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  expect(await commands(page, 'update_check')).toHaveLength(1);
  await card.getByRole('button', { name: '稍后提醒' }).click();
  await expect(card).toHaveCount(0);
  await expect(page.getByLabel('有可用更新')).toBeVisible();
  await page.clock.fastForward(24 * 60 * 60_000 + 100);
  card = page.getByRole('complementary', { name: '更新提醒' });
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: '查看详情' }).click();
  const details = page.getByRole('complementary', { name: '更新详情' });
  await expect(details).toContainText('更新内容');
  await shot(page, '07-update-details');
  await details.getByRole('button', { name: '下载更新' }).click();
  await page.clock.runFor(500);
  await expect(details.getByRole('progressbar')).toBeVisible();
  await expect(details).toContainText('MB');
  await details.getByRole('button', { name: '收起下载' }).click();
  await expect(details).toHaveCount(0);
  await pane(page, 1).getByRole('button', { name: '窗格高亮' }).click();
  await page.getByRole('button', { name: '版本 v0.1.0 与更新' }).click();
  await details.getByRole('button', { name: '取消下载' }).click();
  await expect(details.getByRole('button', { name: '下载更新' })).toBeVisible();
  await page.clock.runFor(300);
  await details.getByRole('button', { name: '下载更新' }).click();
  await page.clock.runFor(2200);
  await expect(details).toContainText('网络连接中断');
  await details.getByRole('button', { name: '重试下载' }).click();
  await page.clock.runFor(600);
  await expect(details).toContainText('通过签名校验');
  await details.getByRole('button', { name: '退出并安装' }).click();
  await page.clock.runFor(400);
  await expect(details).toContainText('安装程序暂时无法启动');
  await details.getByRole('button', { name: '重试安装' }).click();
  await page.clock.runFor(400);
  await expect(details).toContainText('正在启动安装程序');
  expect(await commands(page, 'update_download')).toHaveLength(3);
  expect(await commands(page, 'update_install')).toHaveLength(2);
});
