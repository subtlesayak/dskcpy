"""Assemble checked desktop archives with the separately verified signed APK.

This does not launch, install or sign a desktop application. CI's unsigned
desktop qualification flags remain unchanged. The original source payload must
match its manifest before any assembly; every unchanged ZIP entry is preserved.
"""
import argparse
import copy
import hashlib
import json
import pathlib
import posixpath
import re
import stat
import zipfile


def digest(data):
    return hashlib.sha256(data).hexdigest()


def selected(name):
    return name != 'app/gui/package-lock.json' and (
        name == 'app/package.json' or name.startswith(('app/desktop/', 'app/gui/', 'host/bin/', 'host/licenses/')))


def index(archive):
    result = {}
    assert len(archive.infolist()) < 100000, 'Unexpected archive entry count'
    assert sum(i.file_size for i in archive.infolist()) < 4 * 1024**3, 'Unexpected archive size'
    for info in archive.infolist():
        name = info.filename.replace('\\', '/')
        path = pathlib.PurePosixPath(name)
        assert not path.is_absolute() and '..' not in path.parts and '\x00' not in name
        assert str(path) == name.rstrip('/') and name not in result, 'Unsafe or duplicate archive path'
        assert not any(p in ['.git', '.codex', '.aws'] for p in path.parts)
        assert not name.lower().endswith(('.jks', '.keystore', '.p12', '.pfx')), 'Private key container in archive'
        if stat.S_ISLNK(info.external_attr >> 16):
            target = archive.read(info).decode('utf-8')
            resolved = posixpath.normpath(posixpath.join(posixpath.dirname(name), target))
            assert not target.startswith(('/', '\\')) and resolved.startswith(path.parts[0] + '/'), 'Link escapes app bundle'
        result[name] = info
    return result


def verify(archive, files, prefix, manifest):
    expected = {e['path']: e for e in manifest['files'] if selected(e['path'])}
    actual = {n[len(prefix):] for n, i in files.items() if n.startswith(prefix) and not i.is_dir() and selected(n[len(prefix):])}
    assert len(expected) == sum(selected(e['path']) for e in manifest['files'])
    assert actual == set(expected), 'Missing or additional first-party/native/notice payload'
    for name, entry in expected.items():
        data = archive.read(files[prefix + name])
        assert len(data) == entry['bytes'] and digest(data) == entry['sha256'], name
    return len(expected)


def assemble(input_path, output_path, apk, server, receipt):
    source = receipt['source']
    companions = {'host/bin/reverse-display.apk': apk.read_bytes(), 'host/bin/scrcpy-server': server.read_bytes()}
    assert digest(companions['host/bin/reverse-display.apk']) == receipt['apkSHA256']
    assert digest(companions['host/bin/scrcpy-server']) == receipt['serverSHA256']
    assert receipt['signatureVerified'] and receipt['existingDevelopmentKeyUsed']
    assert not output_path.exists(), 'Refuse to replace a previous release asset'
    with zipfile.ZipFile(input_path) as original:
        files = index(original)
        names = [n for n in files if n.endswith('/host/build-manifest.json')]
        assert len(names) == 1
        manifest_name = names[0]
        prefix = manifest_name[:-len('host/build-manifest.json')]
        manifest = json.loads(original.read(files[manifest_name]))
        assert manifest['sourceCommit'] == source and not manifest['sourceModified']
        assert manifest['product'] == 'dskcpy-host-desktop-development'
        assert not manifest['qualification']['signed'] and not manifest['qualification']['publicReleaseReady']
        assert json.loads(original.read(files[prefix + 'app/package.json']))['version'] == receipt['version']
        initial_count = verify(original, files, prefix, manifest)
        old_manifest = digest(original.read(files[manifest_name]))
        for name, data in companions.items():
            assert prefix + name not in files
            manifest['files'].append({'path': name, 'bytes': len(data), 'sha256': digest(data)})
        manifest['files'].sort(key=lambda e: e['path'])
        manifest['androidCompanion'] = {
            'sourceCommit': receipt['androidSource'], 'version': receipt['version'], 'versionCode': receipt['versionCode'],
            'sha256': receipt['apkSHA256'], 'signatureVerified': True,
            'developmentSigner': True, 'physicalUpgradeQualified': False,
        }
        manifest['releaseAssembly'] = {'sourceArchiveSha256': digest(input_path.read_bytes()),
            'originalManifestSha256': old_manifest, 'unchangedRuntimeFiles': True,
            'toolSha256': digest(pathlib.Path(__file__).read_bytes())}
        manifest_bytes = (json.dumps(manifest, indent=2) + '\n').encode()
        with zipfile.ZipFile(output_path, 'x', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as output:
            for name, info in files.items():
                target = copy.copy(info)
                target.filename = name
                data = manifest_bytes if name == manifest_name else original.read(info)
                output.writestr(target, data)
            for name, data in companions.items():
                info = zipfile.ZipInfo(prefix + name)
                info.create_system = 3
                info.external_attr = (stat.S_IFREG | 0o644) << 16
                info.compress_type = zipfile.ZIP_DEFLATED
                output.writestr(info, data)
        with zipfile.ZipFile(output_path) as output:
            final_files = index(output)
            assert set(final_files) == set(files) | {prefix + n for n in companions}
            assert output.testzip() is None
            final_manifest = json.loads(output.read(final_files[manifest_name]))
            checked = verify(output, final_files, prefix, final_manifest)
            for name, info in files.items():
                if name != manifest_name:
                    assert digest(output.read(final_files[name])) == digest(original.read(info)), name
            if manifest['platform'] == 'darwin':
                native = files[prefix + 'host/bin/scrcpy']
                assert native.external_attr >> 16 & 0o111, 'Native executable bits lost'
            assert checked == initial_count + 2
    return {'source': source, 'platform': manifest['platform'], 'architecture': manifest['architecture'],
            'sha256': digest(output_path.read_bytes()), 'bytes': output_path.stat().st_size,
            'originalEntriesPreserved': len(files) - 1, 'verifiedFirstPartyNativeNoticeFiles': checked,
            'apkSHA256': receipt['apkSHA256'], 'desktopSigned': False, 'notarized': False,
            'physicalQualified': False, 'installed': False}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    for name in ['input', 'output', 'apk', 'server', 'android-receipt', 'receipt']:
        parser.add_argument('--' + name, type=pathlib.Path, required=True)
    args = parser.parse_args()
    result = assemble(args.input, args.output, args.apk, args.server,
                      json.loads(args.android_receipt.read_text()))
    args.receipt.write_text(json.dumps(result, indent=2) + '\n')
    print(json.dumps(result))
