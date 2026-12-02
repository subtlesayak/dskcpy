import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { removeFinderMetadata } from '../../tools/build-identity.mjs';
import { macDesktopTarget } from '../package-mac.mjs';
test('Mac packaging selects the matching Electron architecture only after host and ADB metadata agree', () => {
  for (const [arch, macho, output] of [['arm64', 'arm64', 'mac-arm64'], ['x64', 'x86_64', 'mac']]) {
    const manifest = { platform: 'darwin', architecture: arch, linkage: { architecture: macho }, usbRuntime: { linkage: { architecture: macho } } };
    assert.deepEqual(macDesktopTarget(arch, manifest), { architecture: arch, macho, flag: `--${arch}`, output });
    for (const changed of [{ platform: 'win32' }, { architecture: 'wrong' }, { linkage: { architecture: 'wrong' } }, { usbRuntime: { linkage: { architecture: 'wrong' } } }])
      assert.throws(() => macDesktopTarget(arch, { ...manifest, ...changed }), /matching/);
    assert.throws(() => macDesktopTarget(arch, null), /matching/);
  }
  for (const arch of ['ia32', 'riscv64', 'ppc64']) assert.throws(() => macDesktopTarget(arch, {}), /Unsupported/);
});

test('Mac packaging removes Finder metadata without following directory links', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'dskcpy-finder-metadata-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const output = path.join(temp, 'output'), dependency = path.join(output, 'node_modules', 'fixture');
  const outside = path.join(temp, 'outside');
  await mkdir(dependency, { recursive: true });
  await mkdir(outside);
  await writeFile(path.join(output, '.DS_Store'), 'root metadata');
  await writeFile(path.join(dependency, '.DS_Store'), 'nested metadata');
  await writeFile(path.join(outside, '.DS_Store'), 'outside metadata');
  await writeFile(path.join(dependency, '.DS_Store.expected'), 'ordinary payload');
  if (process.platform !== 'win32') await symlink(outside, path.join(output, 'external'));
  await removeFinderMetadata(output);
  for (const directory of [output, dependency]) {
    await assert.rejects(readFile(path.join(directory, '.DS_Store')), { code: 'ENOENT' });
  }
  assert.equal(await readFile(path.join(outside, '.DS_Store'), 'utf8'), 'outside metadata');
  assert.equal(await readFile(path.join(dependency, '.DS_Store.expected'), 'utf8'), 'ordinary payload');
});
