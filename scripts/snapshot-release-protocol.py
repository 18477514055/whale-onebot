"""Re-review the Bilibili protocol sources that ship inside the environment package.

Same shape as ``snapshot-release-app.py``: the previous reviewed tree plus exactly the
files that changed, checked against the release leak rules, emitting the manifest whose
SHA-256 the builder pins as ``--bili-pin``.
"""
import argparse
import hashlib
import json
import re
import runpy
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CAND = runpy.run_path(str(ROOT / 'scripts/check-public-candidate.py'))
MOD = runpy.run_path(str(ROOT / 'scripts/bot-modules.py'))
RX, git = CAND['RX'], CAND['git']
SHARED = {'src/segments.mjs', 'src/transport/server.mjs', 'LICENSE', 'THIRD_PARTY_NOTICES.md'}
BASE_REF = 'd78468945cfd0b97997e8343e0073a2b8aeb7a9c'
KEY = re.compile(rb'(?i)(?:sk-[a-z0-9_-]{20,}|github_pat_\w{30,}|ghp_\w{20,}|AKIA[A-Z0-9]{16}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)')


def need(ok, message='gate failed'):
    if not ok:
        raise ValueError(message)


def sha(b):
    return hashlib.sha256(b).hexdigest()


def allowed(name):
    return name in SHARED or (name.startswith('src/platforms/bilibili/') and name.endswith('.mjs'))


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--source', default=str(ROOT))
    p.add_argument('--out', required=True)
    a = p.parse_args()
    src, out = Path(a.source).absolute(), Path(a.out).absolute()
    need(src.is_dir() and not out.exists())
    names = sorted(x.relative_to(src).as_posix() for x in (src / 'src/platforms/bilibili').rglob('*.mjs'))
    files = {n: (src / n).read_bytes() for n in names}
    for n in sorted(SHARED):
        files[n] = (src / n).read_bytes()
    acct = re.search(rb"EXPECTED_ACCOUNT_ID = '(\d+)'",
                     git('show', BASE_REF + ':input/agent-app/src/onebot/local-account-guard.js'))[1].decode()
    legacy = re.search(rb'BotRegistry\.get\("([^"]+)"',
                       git('show', BASE_REF + ':android/app/src/com/whaleonebot/ui/BotRegistry.java'))[1].decode()
    for name, raw in files.items():
        need(allowed(name), 'unexpected protocol path: ' + name)
        need(b'\0' not in raw and raw.decode('utf8') == raw.decode('utf8'), 'binary protocol source: ' + name)
        txt = raw.decode('utf8')
        need(not RX['host-path'].search(txt), 'host path in protocol source: ' + name)
        need(not KEY.search(raw), 'credential-like content in protocol source: ' + name)
        need(acct not in txt and legacy not in txt, 'installation identity in protocol source: ' + name)
    need({'src/platforms/bilibili/service.mjs', 'src/platforms/bilibili/authorized-client.mjs',
          'src/platforms/bilibili/account-actions.mjs', 'src/platforms/bilibili/actions/reply.mjs'} <= set(files),
         'incomplete Bilibili adapter')
    for name in files:
        target = out / name
        MOD['safedirs'](target.parent)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(files[name])
    need(not MOD['linked'](out))
    manifest = MOD['dump']({'schemaVersion': 1, 'files': {k: sha(v) for k, v in files.items()}})
    (out.parent / (out.name + '-manifest.json')).write_bytes(manifest)
    print(json.dumps({'tree': out.relative_to(ROOT).as_posix(), 'files': len(files),
                      'manifest': (out.parent / (out.name + '-manifest.json')).relative_to(ROOT).as_posix(),
                      'manifestSha256': sha(manifest)}, indent=2))


if __name__ == '__main__':
    try:
        main()
    except Exception as e:
        print('ERROR:', e, file=sys.stderr)
        sys.exit(2)
