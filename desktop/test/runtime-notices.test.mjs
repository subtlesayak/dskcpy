import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, lstat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WERIFT_NOTICE, stageRuntimeNotices, verifyElectronNotices, verifyRuntimeNotices } from '../runtime-notices.mjs';
import { inventory } from '../../tools/build-identity.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
const execute = promisify(execFile);

async function fixture(t, overrides = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dskcpy-notices-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = path.join(root, 'app'), host = path.join(root, 'host');
  await mkdir(path.join(app, 'node_modules/werift'), { recursive: true });
  await writeFile(path.join(app, 'node_modules/werift/package.json'), JSON.stringify({ name: 'werift', version: '0.27.0', license: 'MIT', ...overrides }));
  return { root, app, host, notice: path.join(host, 'licenses', WERIFT_NOTICE.file) };
}
for (const platform of ['darwin', 'win32']) {
  test(`packaged Electron and Chromium notices are required on ${platform}`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'dskcpy-electron-notices-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const resources = path.join(root, 'resources');
    await mkdir(resources);
    const notices = platform === 'darwin' ? resources : root;
    const electron = path.join(notices, 'LICENSE.electron.txt');
    const chromium = path.join(notices, 'LICENSES.chromium.html');
    await writeFile(electron, 'Packaged Electron notice');
    await assert.rejects(verifyElectronNotices(resources, platform), /Missing packaged notice: LICENSES\.chromium\.html/);
    await writeFile(chromium, '');
    await assert.rejects(verifyElectronNotices(resources, platform), /Invalid packaged notice: LICENSES\.chromium\.html/);
    await writeFile(chromium, 'Packaged Chromium notices');
    assert.deepEqual(await verifyElectronNotices(resources, platform), { electronRuntimeNoticesVerified: 2 });
  });
}
test('exact dependency receives its upstream notice without replacing bundled third-party text', async t => {
  const f = await fixture(t), thirdParty = path.join(f.app, 'node_modules/werift/THIRD_PARTY_LICENSES_LIBWEBRTC.txt');
  await writeFile(thirdParty, 'existing upstream libwebrtc notice');
  const runtimeNotices = await stageRuntimeNotices(f.app, f.host);
  const manifest = { runtimeNotices, files: await inventory(f.root) };
  assert.deepEqual(await verifyRuntimeNotices(f.app, f.host, manifest), { supplementalRuntimeNoticesVerified: 1, completeNoticesReviewed: false });
  assert.equal(await readFile(thirdParty, 'utf8'), 'existing upstream libwebrtc notice');
  assert.match(await readFile(f.notice, 'utf8'), /^MIT License/);
  const before = await lstat(f.notice);
  assert.deepEqual(await stageRuntimeNotices(f.app, f.host), runtimeNotices);
  const after = await lstat(f.notice);
  assert.equal(after.ino, before.ino); assert.equal(after.mtimeMs, before.mtimeMs);
});
test('a conflicting inherited notice is preserved and rejects staging', async t => {
  const f = await fixture(t);
  await mkdir(path.dirname(f.notice), { recursive: true });
  await writeFile(f.notice, 'different inherited notice');
  await assert.rejects(stageRuntimeNotices(f.app, f.host), /Changed existing runtime notice/);
  assert.equal(await readFile(f.notice, 'utf8'), 'different inherited notice');
});
for (const override of [{ version: '0.28.0' }, { license: 'Unknown' }, { name: 'different-package' }]) {
  test(`changed dependency requires notice review: ${JSON.stringify(override)}`, async t => {
    const f = await fixture(t, override);
    await assert.rejects(stageRuntimeNotices(f.app, f.host), /Review the runtime notice/);
  });
}
test('missing, modified and forged-hash notice payloads cannot pass bundle verification', async t => {
  const f = await fixture(t), runtimeNotices = await stageRuntimeNotices(f.app, f.host);
  const manifest = { runtimeNotices, files: await inventory(f.root) };
  const original = await readFile(f.notice);
  await writeFile(f.notice, 'modified');
  await assert.rejects(verifyRuntimeNotices(f.app, f.host, manifest), /changed runtime notice/);
  const forged = { runtimeNotices, files: await inventory(f.root) };
  await assert.rejects(verifyRuntimeNotices(f.app, f.host, forged), /changed runtime notice/);
  await writeFile(f.notice, original);
  await assert.rejects(verifyRuntimeNotices(f.app, f.host, { ...manifest, runtimeNotices: [] }), /notice record/);
  await assert.rejects(verifyRuntimeNotices(f.app, f.host, { ...manifest, runtimeNotices: [{ ...WERIFT_NOTICE, sha256: '0'.repeat(64) }] }), /notice record/);
  await rm(f.notice);
  await assert.rejects(verifyRuntimeNotices(f.app, f.host, manifest), { code: 'ENOENT' });
});
test('linked notice files are rejected even when their bytes match', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t), runtimeNotices = await stageRuntimeNotices(f.app, f.host);
  const manifest = { runtimeNotices, files: await inventory(f.root) }, original = await readFile(f.notice);
  await rm(f.notice); const target = path.join(f.root, 'notice-target.txt');
  await writeFile(target, original); await symlink(target, f.notice);
  await assert.rejects(stageRuntimeNotices(f.app, f.host), /Changed existing runtime notice/);
  await assert.rejects(verifyRuntimeNotices(f.app, f.host, manifest), /changed runtime notice/);
});
test('Git checkout with automatic Windows line endings preserves the pinned upstream bytes', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dskcpy-notice-checkout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const emptyHooks = path.join(root, 'empty-hooks'); await mkdir(emptyHooks);
  const relative = `desktop/notices/${WERIFT_NOTICE.file}`, notice = path.join(root, relative);
  await mkdir(path.dirname(notice), { recursive: true });
  await writeFile(path.join(root, '.gitattributes'), await readFile(new URL('../../.gitattributes', import.meta.url)));
  await writeFile(notice, await readFile(new URL(`../notices/${WERIFT_NOTICE.file}`, import.meta.url)));
  const git = args => execute('git', ['-c', 'core.autocrlf=true', '-c', 'core.eol=crlf',
    '-c', `core.hooksPath=${emptyHooks}`, '-c', `init.templateDir=${emptyHooks}`,
    '-c', 'core.fsmonitor=false', '-c', `core.attributesFile=${os.devNull}`, ...args], { cwd: root, timeout: 10000 });
  await git(['init', '--quiet']);
  await git(['add', '.gitattributes', relative]);
  await rm(notice);
  await git(['checkout-index', '--force', '--all']);
  assert.equal(createHash('sha256').update(await readFile(notice)).digest('hex'), WERIFT_NOTICE.sha256);
});
