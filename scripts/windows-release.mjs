import { createHash } from 'node:crypto';
import { appendFile, copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const command = process.argv[2];
const base = JSON.parse(await readFile(new URL('../release-config.json', import.meta.url), 'utf8'));
const app = JSON.parse(await readFile(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
const npm = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const cargo = await readFile(new URL('../src-tauri/Cargo.toml', import.meta.url), 'utf8');
const version = app.version;
const release = process.env.TERMINAL_SIGNED_BUILD === 'true';
const key = base.publicKey.trim();
const configuredKey = process.env.TERMINAL_UPDATER_PUBLIC_KEY?.trim();
const configured = { repository: base.repository, publicKey: release ? key : '' };
if (!/^\d+\.\d+\.\d+$/.test(version) || npm.version !== version || !cargo.split(/\r?\n/).includes(`version = "${version}"`)) {
  throw new Error('Stable versions in Cargo.toml, package.json and tauri.conf.json must match.');
}
if (!/^[\w.-]+\/[\w.-]+$/.test(configured.repository) || (process.env.GITHUB_REPOSITORY && release && process.env.GITHUB_REPOSITORY !== configured.repository)) {
  throw new Error('The release repository must match release-config.json.');
}

if (command === 'prepare') {
  if (release && (!key || (configuredKey && configuredKey !== key))) {
    throw new Error('The updater public key must match the key committed in release-config.json.');
  }
  const file = process.argv[3];
  if (!file) throw new Error('A Tauri configuration overlay path is required.');
  await writeFile(file, JSON.stringify({
    bundle: { createUpdaterArtifacts: release },
    plugins: { updater: { pubkey: configured.publicKey, requireSignedVersion: true } },
  }));
  if (process.env.GITHUB_ENV) {
    await appendFile(process.env.GITHUB_ENV, `TERMINAL_RELEASE_CONFIG_JSON=${JSON.stringify(configured)}\n`);
  } else {
    process.stdout.write(JSON.stringify(configured));
  }
} else if (command === 'collect') {
  const [bundleDir, output, packageTime] = process.argv.slice(3);
  if (!bundleDir || !output) throw new Error('Provide the NSIS bundle directory and artifact output directory.');
  const files = await readdir(bundleDir);
  const installers = files.filter(name => name === `Terminal_${version}_x64-setup.exe`);
  if (installers.length !== 1) throw new Error('Expected exactly one Terminal x64 NSIS setup executable.');
  const name = installers[0];
  const source = join(bundleDir, name);
  const bytes = await readFile(source);
  const pe = bytes.length >= 64 ? bytes.readUInt32LE(0x3c) : bytes.length;
  if (pe + 6 > bytes.length || bytes.readUInt16LE(0) !== 0x5a4d || bytes.readUInt32LE(pe) !== 0x4550) {
    throw new Error('NSIS output is not a Windows PE file.');
  }
  // NSIS accepts an x64 app but its own installer bootstrap can use x86 PE.
  const machine = bytes.readUInt16LE(pe + 4);
  if (machine !== 0x14c && machine !== 0x8664) throw new Error('Unexpected NSIS executable architecture.');
  const signature = release ? (await readFile(`${source}.sig`, 'utf8')).trim() : 'REPLACE_WITH_TAURI_SIGNATURE';
  if (release) {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(signature)) throw new Error('Missing or invalid Tauri signature asset.');
    const signedComment = Buffer.from(signature, 'base64').toString('utf8').split(/\r?\n/)
      .find(line => line.startsWith('trusted comment: '));
    if (!signedComment?.split('\t').includes(`version:${version}`)) {
      throw new Error('Tauri signature asset does not declare the expected app version.');
    }
  }
  const notePath = new URL(`../docs/releases/v${version}.md`, import.meta.url);
  const notes = await readFile(notePath, 'utf8');
  const assetUrl = `https://github.com/${configured.repository}/releases/download/v${version}/${name}`;
  const platform = { signature, url: assetUrl };
  const manifest = {
    version, notes: notes.trim(), pub_date: new Date(packageTime ?? Date.now()).toISOString(),
    platforms: { 'windows-x86_64': platform, 'windows-x86_64-nsis': platform },
  };
  await mkdir(output, { recursive: true });
  await copyFile(source, join(output, name));
  const hash = createHash('sha256').update(bytes).digest('hex');
  await writeFile(join(output, 'SHA256SUMS.txt'), `${hash}  ${name}\n`);
  if (release) await copyFile(`${source}.sig`, join(output, `${name}.sig`));
  await writeFile(join(output, release ? 'latest.json' : 'latest.template.json'), JSON.stringify(manifest, null, 2) + '\n');
} else {
  throw new Error('Use prepare or collect.');
}
