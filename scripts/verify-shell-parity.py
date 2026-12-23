#!/usr/bin/env python3
"""[layer: tooling] Compare shared payloads in three existing shells, without extraction."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import tarfile
import zipfile


ROOT = Path(__file__).resolve().parents[1]
PREFIXES = ('linux/daemon/', 'linux/cli/', 'linux/p2p/', 'linux/web-ui/dist/',
            'android/health/', 'input/agent-app/src/', 'src/', 'runtime-core/')
REQUIRED = frozenset((
    'package.json', 'input/agent-app/package.json', 'scripts/verify-login-run.mjs',
    'android/container-bot.mjs', 'android/container-watchdog.mjs', 'android/container-health-writer.mjs',
    'android/bili-protocol-host.mjs', 'android/binding-host.mjs', 'android/health/manual-qr-request.mjs',
    'linux/daemon/host-daemon.mjs', 'linux/daemon/bot-registry.mjs', 'linux/daemon/health-archive.mjs',
    'linux/daemon/bili-session.mjs', 'linux/daemon/extension-library.mjs', 'linux/p2p/host-server.mjs',
    'linux/cli/whale.mjs', 'linux/web-ui/dist/index.html', 'runtime-core/config-schema.json',
    'runtime-core/themes.json', 'input/agent-app/src/core/flow-evidence.js',
    'input/agent-app/src/features/bili-behavior/scheduler.mjs', 'src/bridge/native-bridge.mjs',
    'src/platforms/bilibili/authorized-client.mjs', 'src/platforms/bilibili/service.mjs',
    'market/plugins/index.json', 'market/mcp/index.json', 'market/skills/index.json'))


def inspect_bundle(file):
    hashes = {}
    total = 0

    def add(name, size, opener):
        nonlocal total
        name = name.removeprefix('./')
        prefix, _, rel = name.partition('/')
        if not re.fullmatch(r'whale-onebot-(?:linux-(?:arm64|x64)|win-x64)-[\w.+-]+', prefix):
            raise ValueError('Unexpected bundle root')
        if rel not in REQUIRED and not rel.startswith(PREFIXES):
            return
        if rel in hashes or '..' in rel.split('/') or '\\' in rel or rel.startswith('/'):
            raise ValueError('Duplicate or invalid shared member')
        total += size
        if size > 32 << 20 or total > 256 << 20 or len(hashes) >= 10000:
            raise ValueError('Shared payload exceeds limits')
        with opener() as stream:
            data = stream.read(size + 1)
        if len(data) != size:
            raise ValueError('Incomplete bundle member')
        hashes[rel] = hashlib.sha256(data).digest()

    if file.suffix == '.zip':
        with zipfile.ZipFile(file) as archive:
            for entry in archive.infolist():
                if not entry.is_dir():
                    add(entry.filename, entry.file_size, lambda: archive.open(entry))
    else:
        with tarfile.open(file, 'r|gz') as archive:
            for entry in archive:
                if entry.isfile():
                    add(entry.name, entry.size, lambda: archive.extractfile(entry))
    return hashes


def differences(ref, other):
    return sorted(k for k in REQUIRED | ref.keys() | other.keys()
                  if k not in ref or ref.get(k) != other.get(k))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dist', type=Path, default=ROOT / 'dist')
    parser.add_argument('--version', default=json.loads((ROOT / 'package.json').read_bytes())['version'])
    args = parser.parse_args()
    if not re.fullmatch(r'\d+\.\d+\.\d+(?:[-+][\w.-]+)?', args.version):
        parser.error('Invalid version')
    windows = inspect_bundle(args.dist / f'whale-onebot-win-x64-{args.version}.zip')
    failed = False
    for arch in ('x64', 'arm64'):
        linux = inspect_bundle(args.dist / f'whale-onebot-linux-{arch}-{args.version}.tar.gz')
        diff = differences(windows, linux)
        print(f'linux-{arch} vs win-x64: {len(linux)} / {len(windows)} shared files, {len(diff)} differences')
        for rel in diff[:30]:
            print('  ' + repr(rel))
        failed |= bool(diff)
    return int(failed)


if __name__ == '__main__':
    raise SystemExit(main())
