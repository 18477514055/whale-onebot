"""Offline, read-only identity check for the specific 13022 Debug candidate.

The trust anchor is the previously verified artifact, never the current build
directory, the latest version on disk, or a checksum supplied by the APK.
"""
import argparse
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CANDIDATE = ROOT / 'android/out-debug/whale-onebot-1.3.22-debug.apk'
APK_SHA = 'bd3ff5f342708eedfc009e3437a66dad6bdef7aa64df70d418df878ad5627812'
CERT_SHA = 'f55dd1bd7b1185903e14373feb13a54510775c2d9242540d7fa7fa3d5802c365'
ARCHIVES = {
    'core': ('1.3.14', 319, '7b3ebc60d76c4e47522e39f7768c5d01923f407490133efe5a328b838c4a3026'),
    'standalone': ('1.3.14-local', 329, '33c2803641910684d42615df1a80beabe1f1e1f09e2a00289c6d5877af28f0b1'),
}


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def fingerprint(apk):
    require(apk.is_file() and not apk.is_symlink(), 'not a regular local APK')
    require(apk.stat().st_size == 114342840, 'unexpected APK size')
    with apk.open('rb') as src:
        require(hashlib.file_digest(src, 'sha256').hexdigest() == APK_SHA, 'unexpected APK digest')


def check_payload(z, version, size):
    manifest = json.loads(z.read('manifest.json'))
    require((manifest['id'], manifest['kind'], manifest['abi'], manifest['version']) ==
            ('core', 'core', 1, version), 'wrong core identity')
    files = manifest['files']
    require(isinstance(files, dict) and len(files) == size, 'wrong manifest count')
    expected = {'manifest.json'} | {'payload/' + rel for rel in files}
    require(len(z.infolist()) == len(expected) and set(z.namelist()) == expected, 'archive membership mismatch')
    for rel, digest in files.items():
        require(hashlib.sha256(z.read('payload/' + rel)).hexdigest() == digest, 'payload digest mismatch')
    return len(files)


def check_android(badging, signature):
    require(re.search(r"^package: name='com\.whaleonebot' versionCode='13022' versionName='1\.3\.22'", badging, re.M)
            and 'application-debuggable' in badging.splitlines(), 'wrong Android package, version or build type')
    require('Verified using v3 scheme (APK Signature Scheme v3): true' in signature.splitlines(), 'v3 signature missing')
    require('Number of signers: 1' in signature.splitlines() and
            'Signer #1 certificate SHA-256 digest: ' + CERT_SHA in signature.splitlines(), 'wrong signing certificate')


def verify(apk, tools):
    fingerprint(apk)
    counts = {}
    with zipfile.ZipFile(apk) as z:
        require(len(set(z.namelist())) == len(z.infolist()) and z.testzip() is None, 'APK archive mismatch')
        for name, (version, size, digest) in ARCHIVES.items():
            data = z.read('assets/bundled/' + name + '.zip')
            require(hashlib.sha256(data).hexdigest() == digest, 'wrong embedded ' + name)
            with zipfile.ZipFile(io.BytesIO(data)) as nested:
                counts[name] = check_payload(nested, version, size)

    def run(*args):
        return subprocess.run(args, capture_output=True, check=True, timeout=60,
                              encoding='utf-8', errors='replace').stdout

    suffix = '.exe' if os.name == 'nt' else ''
    badging = run(tools / ('aapt' + suffix), 'dump', 'badging', apk)
    run(tools / ('zipalign' + suffix), '-c', '-p', '4', apk)
    signature = run('java', '-jar', tools / 'lib/apksigner.jar', 'verify', '--verbose', '--print-certs', apk)
    check_android(badging, signature)
    fingerprint(apk)
    return {'artifactVerified': True, 'versionCode': 13022, 'sha256': APK_SHA,
            'payloadsVerified': counts, 'deviceChecked': False, 'deploymentAuthorized': False}


if __name__ == '__main__':
    sdk = os.getenv('ANDROID_HOME') or os.getenv('ANDROID_SDK_ROOT') or Path(os.getenv('LOCALAPPDATA', '')) / 'Android/Sdk'
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('apk', nargs='?', type=Path, default=CANDIDATE)
    parser.add_argument('--tools', type=Path, default=Path(sdk) / 'build-tools/36.0.0')
    args = parser.parse_args()
    try:
        print(json.dumps(verify(args.apk.absolute(), args.tools.absolute())))
    except (ValueError, OSError, KeyError, zipfile.BadZipFile, subprocess.SubprocessError) as exc:
        print('FAIL:', exc, file=sys.stderr)
        sys.exit(1)
