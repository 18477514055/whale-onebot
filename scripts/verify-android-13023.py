"""Read-only offline verifier for the 13023 Debug build; never contacts a device."""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import zipfile

ROOT = Path(__file__).resolve().parents[1]
# Reuse only the manifest verifier; the old APK and its trust anchors stay separate.
check_payload = runpy.run_path(str(ROOT / 'scripts/verify-android-13022.py'))['check_payload']
APK = ROOT / 'android/out-debug/whale-onebot-1.3.23-debug.apk'
SHA = 'f1627ea4bb68dce11e37764ee717999d01c90301d537c86231cc0db3f9bd7522'
CERT = 'f55dd1bd7b1185903e14373feb13a54510775c2d9242540d7fa7fa3d5802c365'
PAYLOADS = {
    'core': ('1.3.14', 319, '7b3ebc60d76c4e47522e39f7768c5d01923f407490133efe5a328b838c4a3026'),
    'standalone': ('1.3.14-local', 329, '1aedd3c9af7684787629c53dcabcfd4f14fd1e833107a1568e1d5713a09485e6')
}


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def identity(file):
    require(file.is_file() and not file.is_symlink() and file.stat().st_size == 114392834, 'not the 13023 candidate')
    with file.open('rb') as stream:
        require(hashlib.file_digest(stream, 'sha256').hexdigest() == SHA, 'unexpected APK digest')


def catalog(z):
    prefix = 'assets/extension-catalog/'
    expected = set()
    counts = {}
    for kind, key, total in [('plugins', 'plugins', 5), ('mcp', 'servers', 15), ('skills', 'skills', 3)]:
        name = prefix + kind + '.json'
        expected.add(name)
        rows = json.loads(z.read(name))[key]
        require(len(rows) == total == len({row['id'] for row in rows}), 'incorrect catalog: ' + kind)
        counts[kind] = total
        if kind != 'skills':
            continue
        for row in rows:
            require(re.fullmatch('[a-z0-9][a-z0-9_-]{0,63}', row['id']), 'invalid skill id')
            require(set(row['files']) == {'SKILL.md', 'skill.json'}, 'unexpected skill files')
            for leaf, meta in row['files'].items():
                filename = prefix + 'packs/' + row['id'] + '/' + leaf
                expected.add(filename)
                data = z.read(filename)
                require(len(data) == meta['bytes'] and hashlib.sha256(data).hexdigest() == meta['sha256'], 'incorrect bundled skill: ' + filename)
    require(expected == {n for n in z.namelist() if n.startswith(prefix) and not n.endswith('/')}, 'catalog membership mismatch')
    return counts


def verify(apk, tools):
    identity(apk)
    with zipfile.ZipFile(apk) as z:
        require(len(z.infolist()) == len(set(z.namelist())) and z.testzip() is None, 'APK integrity error')
        counts = catalog(z)
        dex = z.read('classes.dex')
        for marker in ['全局扩展库', '扩展选用', '从库选用插件', '从技能库选用', '从 MCP 库选用',
                       '/api/mcp/select', 'consoleRunId', '__expectedMcp', '/api/skills/import/install', 'expectedSha256']:
            require(marker.encode() in dex, 'missing DEX marker: ' + marker)
        payloads = {}
        for name, (version, size, digest) in PAYLOADS.items():
            blob = z.read('assets/bundled/' + name + '.zip')
            require(hashlib.sha256(blob).hexdigest() == digest, 'unexpected archive: ' + name)
            with zipfile.ZipFile(io.BytesIO(blob)) as nested:
                payloads[name] = check_payload(nested, version, size)

    def run(*cmd):
        return subprocess.run(cmd, check=True, stdout=subprocess.PIPE, encoding='utf-8', errors='replace', timeout=60).stdout

    suffix = '.exe' if os.name == 'nt' else ''
    info = run(tools / ('aapt' + suffix), 'dump', 'badging', apk)
    require(re.search(r"^package: name='com\.whaleonebot' versionCode='13023' versionName='1\.3\.23'", info, re.M)
            and 'application-debuggable' in info.splitlines(), 'incorrect package, version or variant')
    run(tools / ('zipalign' + suffix), '-c', '-p', '4', apk)
    sig = run('java', '-jar', tools / 'lib/apksigner.jar', 'verify', '--verbose', '--print-certs', apk).splitlines()
    require('Verified using v3 scheme (APK Signature Scheme v3): true' in sig and 'Number of signers: 1' in sig
            and 'Signer #1 certificate SHA-256 digest: ' + CERT in sig, 'incorrect signature')
    identity(apk)
    return dict(versionCode=13023, sha256=SHA, catalog=counts, payloadsVerified=payloads, deviceChecked=False, deploymentAuthorized=False)


if __name__ == '__main__':
    sdk = os.getenv('ANDROID_HOME') or os.getenv('ANDROID_SDK_ROOT') or Path(os.getenv('LOCALAPPDATA', '')) / 'Android/Sdk'
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('apk', nargs='?', type=Path, default=APK)
    parser.add_argument('--tools', type=Path, default=Path(sdk) / 'build-tools/36.0.0')
    args = parser.parse_args()
    try:
        print(json.dumps(verify(args.apk.absolute(), args.tools.absolute())))
    except (OSError, ValueError, KeyError, TypeError, zipfile.BadZipFile, subprocess.SubprocessError) as error:
        parser.exit(1, 'FAIL: ' + str(error) + '\n')
