import { chromium } from '@playwright/test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const prototype = resolve('prototype/terminal-redesign-v4.html');
const hash = createHash('sha256').update(await readFile(prototype)).digest('hex');
if (hash !== 'e450f573280ebb712ef4aaab1b1406ee7324a97ffbe41a9bcccef9428eb57aa5') {
  throw new Error(`Unexpected prototype SHA-256: ${hash}`);
}

const evidence = process.env.TERMINAL_CAPTURE ?? resolve('docs/screenshots-v4');
const destination = resolve(evidence, 'reference');
await mkdir(destination, { recursive: true });
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const scenes = [
  ['01-dark-single', 'single'],
  ['02-host-drawer-drop', 'drag'],
  ['03-sftp-list', 'sftp', page => page.locator('[data-act=file-close]').click()],
  ['04-sftp-preview', 'sftp'],
  ['05-quad', 'quad'],
  ['06-highlights', 'hl-settings'],
  ['07-light-single', 'single', light],
  ['08-light-search', 'find', light],
  ['08b-light-command', 'palette', light],
  ['11-inline-fingerprint', 'auth'],
  ['12-command-sticky', 'single', async page => {
    for (let count = 0; count < 6; count++) {
      const input = page.locator('[data-in]').first();
      await input.fill('journalctl -u api-gateway -n 10');
      await input.press('Enter');
    }
    const scroll = page.locator('[data-scroll]').first();
    await scroll.evaluate(element => {
      const second = element.querySelectorAll('.blk')[1];
      element.scrollTop = second.offsetTop + 42;
    });
  }],
  ['13-command-folded', 'single', page => page.locator('[data-act=blk-fold]').first().dispatchEvent('click')],
  ['14-command-expanded', 'single'],
  ['15-settings-logs', 'hl-settings', page => page.locator('[data-sec=log]').click()],
  ['16-settings-appearance', 'hl-settings', page => page.locator('[data-sec=appearance]').click()],
  ['17-workspace-drawer', 'side', async page => {
    await page.keyboard.press('Control+b');
    await page.locator('[data-act=open-ws]').first().click();
    if (!await page.locator('#leftDrawer').isVisible()) await page.keyboard.press('Control+b');
  }],
];
const captures = [];

function light(page) {
  return page.locator('[data-demo=theme]').dispatchEvent('click');
}

try {
  for (const [name, demo, arrange] of scenes) {
    const address = pathToFileURL(prototype);
    address.searchParams.set('demo', demo);
    await page.goto(address.href);
    // Remove desktop and review chrome, keeping the reference app layout at the same viewport size.
    await page.addStyleTag({ content: `
      body { margin: 0 !important; padding: 0 !important; display: block !important; }
      #win { width: 100vw !important; height: 100vh !important; max-width: none !important;
        max-height: none !important; border-radius: 0 !important; box-shadow: none !important; }
      .review, #toast { display: none !important; }
    ` });
    // Recompute positions that the reference derives from the on-screen window.
    await page.evaluate(() => window.dispatchEvent(new Event('resize')));
    if (demo === 'drag') await page.locator('[data-demo=drag]').dispatchEvent('click');
    await arrange?.(page);
    await page.locator('#win').screenshot({ path: resolve(destination, name + '.png'), animations: 'disabled', caret: 'hide' });
    captures.push(name);
  }

  for (let offset = 0; offset < captures.length; offset += 3) {
    const items = await Promise.all(captures.slice(offset, offset + 3).map(async name => ({
      name,
      files: await Promise.all([destination, evidence].map(async dir => {
        const png = await readFile(resolve(dir, name + '.png'));
        if (png.readUInt32BE(16) !== 1280 || png.readUInt32BE(20) !== 800) throw new Error(`Unexpected dimensions for ${name}`);
        return 'data:image/png;base64,' + png.toString('base64');
      })),
    })));
    const png = await page.evaluate(async rows => {
      const canvas = document.createElement('canvas');
      canvas.width = 1280;
      canvas.height = rows.length * 426;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#111';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.font = '15px monospace';
      for (let row = 0; row < rows.length; row++) {
        const y = row * 426;
        ctx.fillStyle = '#fff';
        ctx.fillText(rows[row].name + ' · owner prototype', 8, y + 19);
        ctx.fillText('Production build · isolated UI data', 650, y + 19);
        for (let column = 0; column < 2; column++) {
          const image = new Image();
          image.src = rows[row].files[column];
          await image.decode();
          ctx.drawImage(image, column * 640, y + 26, 640, 400);
        }
      }
      return canvas.toDataURL().split(',')[1];
    }, items);
    await mkdir(resolve(evidence, 'comparison'), { recursive: true });
    await writeFile(resolve(evidence, 'comparison', `group-${offset / 3 + 1}.png`), Buffer.from(png, 'base64'));
  }
} finally {
  await browser.close();
}
