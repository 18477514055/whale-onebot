"""Re-review the release app tree before a new version is built.

The builder (``build-bot-release.py``) refuses the private working tree and only packs
whatever an external manifest lists.  A new version therefore needs a *re-reviewed*
snapshot: the previous reviewed base, plus exactly the files the owner changed since,
run through the same sanitisation rules.  Anything that drifts without being declared
here fails, so a stray edit can never slip into a public artifact.
"""
import argparse
import hashlib
import json
import re
import runpy
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MOD = runpy.run_path(str(ROOT / 'scripts/bot-modules.py'))
CAND = runpy.run_path(str(ROOT / 'scripts/check-public-candidate.py'))
RX, git = CAND['RX'], CAND['git']
IDS, scope = MOD['IDS'], MOD['scope']

# Files whose public form is not the working-tree form.  Three are whole-file
# replacements handed to emit(); the other three are forced back to upstream public
# examples so no installation-specific sample values ship.
REPLACED = ('src/core/legacy-companion.js', 'src/llm/local-prompt.js', 'src/llm/local-prompt-segments.js',
            'ui/pages/chat.js', 'ui/pages/settings.js', 'ui/status-refresh.js')
REGEX = {'src/onebot/local-account-guard.js': "replace_pairs", 'src/onebot/local-notify-guard.js': "replace_pairs",
         'src/binding-supervisor.mjs': 'companion', 'src/memory/legacy-companion-read.js': 'primary'}
SCRUB = re.compile(r'^(?:[ \t]*//|[ \t]*\*|[ \t]*#|[ \t]*<!--)')
# Conventional billable tokens must never appear, in any form.
KEY = re.compile(rb'(?i)(?:sk-[a-z0-9_-]{20,}|github_pat_\w{30,}|ghp_\w{20,}|AKIA[A-Z0-9]{16}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)')
# Attribution files are added by the builder from the reviewed base; the working tree
# carries them under third-party/ or not at all.
CARRY = {'LICENSE', 'THIRD_PARTY_NOTICES.md', 'src/platform-modules/qq/LICENSE', 'src/platform-modules/qq/THIRD_PARTY_NOTICES.md',
         'src/platform-modules/bilibili/LICENSE', 'src/platform-modules/bilibili/THIRD_PARTY_NOTICES.md'}


def need(ok, message="gate failed"):
    if not ok:
        raise ValueError(message)


def sha(b):
    return hashlib.sha256(b).hexdigest()


def unix(b):
    return b.replace(b'\r\n', b'\n')


def owners(name):
    return [mid for mid in IDS if scope(mid, name)]


def transformed(path, raw):
    """Apply the per-file public projection; ``raw`` is the working-tree bytes."""
    text = unix(raw).decode()
    if path == 'src/onebot/local-account-guard.js':
        text = text.replace("'" + ACCT + "'", 'null').replace(
            'const matches = (obj, field) => obj &&', 'const matches = (obj, field) => expected !== null && obj &&')
        need('expected !== null && obj &&' in text)
    elif path == 'src/onebot/local-notify-guard.js':
        text = text.replace('if (identity !== EXPECTED_ACCOUNT_ID && identity !== Number(EXPECTED_ACCOUNT_ID))',
                            'if (EXPECTED_ACCOUNT_ID === null || (identity !== EXPECTED_ACCOUNT_ID && identity !== Number(EXPECTED_ACCOUNT_ID)))')
        need('EXPECTED_ACCOUNT_ID === null ||' in text)
    elif path == 'src/binding-supervisor.mjs':
        text, n = re.subn(r'  if \(companion\) \{\n.*?\n  \}',
                          "  if (companion) throw Error('Private legacy enrollment is not available in this distribution');",
                          text, count=1, flags=re.S)
        need(n == 1)
    elif path == 'src/memory/legacy-companion-read.js':
        text, n = re.subn(r'function primary\(\) \{.*?\n\}', 'function primary() { return null; }', text, count=1, flags=re.S)
        need(n == 1)
    return text.encode()


def scrub(raw):
    """Neutralise comment lines that carry a host path or an installation identity."""
    out = []
    for line in raw.decode().splitlines(keepends=True):
        if ((RX['host-path'].search(line) or re.search(r'(?<!\w)\d{6,13}(?!\w)', line))
                and SCRUB.match(line) and not re.search('copyright|license|spdx', line, re.I)):
            head = line.lstrip()
            if head.startswith('//'):
                line = '// Distribution source.\n'
            elif head.startswith('*') and '*/' not in line:
                line = ' *\n'
        out.append(line)
    return ''.join(out).encode()


def projection(path, raw):
    if path in REPLACED:
        return BASE_TREE[path]
    if path == 'package.json':
        pkg = json.loads(unix(raw))
        return MOD['dump']({k: pkg[k] for k in ('name', 'version', 'type', 'engines', 'dependencies', 'license')})
    if path in REGEX:
        return scrub(transformed(path, raw))
    return scrub(unix(raw))


def main():
    global ACCT, BASE_TREE
    p = argparse.ArgumentParser()
    p.add_argument('--base', required=True, help='previously reviewed app tree')
    p.add_argument('--source', default=str(ROOT / 'input/agent-app'))
    p.add_argument('--changed', required=True, help='comma separated paths relative to --source')
    p.add_argument('--out', required=True, help='new reviewed app tree (must not exist)')
    a = p.parse_args()
    base, src, out = Path(a.base).absolute(), Path(a.source).absolute(), Path(a.out).absolute()
    for d in (base, src):
        need(d.is_dir())
    need(not out.exists())
    ACCT = re.search(rb"EXPECTED_ACCOUNT_ID = '(\d+)'", (src / 'src/onebot/local-account-guard.js').read_bytes())[1].decode()
    legacy = re.search(rb'BotRegistry\.get\("([^"]+)"',
                       git('show', 'd78468945cfd0b97997e8343e0073a2b8aeb7a9c:android/app/src/com/whaleonebot/ui/BotRegistry.java'))[1].decode()
    need(ACCT != legacy and len(ACCT) >= 6 and len(legacy) >= 6)

    base_paths = sorted(x.relative_to(base).as_posix() for x in base.rglob('*') if x.is_file())
    BASE_TREE = {x: (base / x).read_bytes() for x in base_paths}
    src_paths = sorted(x.relative_to(src).as_posix() for x in src.rglob('*') if x.is_file())
    changed = [x.strip() for x in a.changed.split(',') if x.strip() and x.strip() != 'none']
    files = {}
    for name in base_paths:
        need(len(owners(name)) == 1, 'reviewed path outside module schema: ' + name)
        if name in CARRY:
            # Attribution material is injected by the release pipeline, not by the tree.
            need(not (src / name).exists(), 'carried file also present upstream: ' + name)
            files[name] = BASE_TREE[name]
            continue
        want = projection(name, (src / name).read_bytes())
        if name in changed:
            files[name] = want
        else:
            # The line scrub only ever ran on files that were not already public, so an
            # untouched file may legitimately still carry a scrubbable comment.  Accept
            # either form, but require that no real byte changed.
            need(want == BASE_TREE[name] or unix((src / name).read_bytes()) == BASE_TREE[name],
                 'undeclared drift in reviewed tree: ' + name)
            files[name] = BASE_TREE[name]
    for name in changed:
        need((src / name).is_file(), 'missing changed input: ' + name)
        need(len(owners(name)) == 1, 'changed path outside module schema: ' + name)
        files[name] = projection(name, (src / name).read_bytes())
    for name, raw in files.items():
        txt = raw.decode()
        need(b'\0' not in raw, 'binary payload in reviewed tree: ' + name)
        # The reviewed base is the reference: a new version may not add a host path, a
        # billable token, or the installation's own identities.  Matches already present
        # in the base are known false positives (e.g. "Home/End" in a key list).
        allowed = sorted(RX['host-path'].findall(BASE_TREE.get(name, b'').decode('utf8', 'replace')))
        need(sorted(RX['host-path'].findall(txt)) == allowed, 'host path survived review: ' + name)
        need(not KEY.search(raw), 'credential-like content in reviewed tree: ' + name)
        need(ACCT not in txt and legacy not in txt, 'installation identity in reviewed tree: ' + name)
    safedirs = MOD['safedirs']
    for name in files:
        target = out / name
        safedirs(target.parent)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(files[name])
    need(not MOD['linked'](out))
    manifest = MOD['dump']({'schemaVersion': 1, 'files': {k: sha(v) for k, v in files.items()}})
    (out.parent / (out.name + '-manifest.json')).write_bytes(manifest)
    print(json.dumps({'tree': out.relative_to(ROOT).as_posix(), 'files': len(files),
                      'manifest': (out.parent / (out.name + '-manifest.json')).relative_to(ROOT).as_posix(),
                      'manifestSha256': sha(manifest), 'changed': sorted(changed),
                      'added': sorted(set(files) - set(base_paths))}, indent=2))


if __name__ == '__main__':
    try:
        main()
    except Exception as e:
        print('ERROR:', e, file=sys.stderr)
        sys.exit(2)
