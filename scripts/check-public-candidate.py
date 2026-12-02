"""Local source review. No network, matched text, private filenames or Git messages in output."""
import argparse
import collections
import hashlib
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
BASE = '2cecfab452081be18998f1691a45600bfd6fd8a7'
ALLOW = {'src/platforms/bilibili/client.mjs':
         'fb537781cff4f00302c8c2c9ad0b4bedfaf4f00bc610efb4d4d9b2fd84d01dac',
         'test/bili-client.test.mjs':
         'bb97cd351cd9ffe0e24697a261a70500ca39244e2e4198a959db4bdab7db7527'}
NOTICES = ('LICENSE', 'THIRD_PARTY_NOTICES.md', 'third-party/qq-agent-plus/LICENSE')
RULES = {
 'host-path': r'(?:\b[a-z]:[\\/]|/(?:Users|home)/[^/\s$<>]+/|\\\\[\w.-]+\\[\w$.-]+\\)',
 'lan-address': r'(?<![\w.])(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)\.(?:\d{1,3}\.){1,2}\d{1,3}(?![\w.])',
 'device-selector': r'''(?:\bserial(?:Number)?\s*[:=]\s*["'][\w.:-]{5,}|\badb(?:\.exe)?\s+-s\s+[\w.:-]{5,})''',
 'machine-identity': r'''\b(?:machineId|deviceId|androidId|android_id)\s*[:=]\s*["'][a-z\d_.:-]{5,}["']''',
 'principal-like': r'''(?<![\w.])[1-9]\d{5,12}(?![\w.])|(?:accountId|uid|uin|peerId|ownerId|user_id)["']?\s*[:=]\s*["']?[1-9]\d{4}(?!\d)''',
 'legacy-binding': r'''(?:BotRegistry\.get|legacyQQ|legacyPrimary)\s*\(\s*["'][^"']+["']''',
 'credential-like': r'''(?:-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[\w]{30,}|(?:AKIA|ASIA)[A-Z0-9]{16}|sk-[\w-]{20,}|xox[baprs]-[\w-]{12,})|(?:password|api[_-]?key|client[_-]?secret|access[_-]?token|authorization|SESSDATA|bili_jct|skey|pt4_token)["']?\s*[:=]\s*["'][^\s"'${}]{4,}["']|\bBearer\s+[\w.+/=-]{12,}|https?://[^\s/@:]+:[^\s/@]+@)''',
 'credential-file': r'(?:^|/)(?:\.env(?:\..*)?|id_rsa|[^/]+\.(?:pem|pfx|p12|jks|keystore)|credentials\.json)$',
}
RX = {k:re.compile(v,re.I) for k,v in RULES.items()}

def require(ok):
    if not ok: raise ValueError('gate failed')

def git(*args, cwd=ROOT, data=None):
    env = {k:v for k,v in os.environ.items() if not k.upper().startswith('GIT_')}
    env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull, GIT_NO_REPLACE_OBJECTS='1', GIT_ALLOW_PROTOCOL='file')
    p = subprocess.run(['git','-c','core.hooksPath='+os.devnull,*args],cwd=cwd,input=data,capture_output=True,env=env)
    require(not p.returncode)
    return p.stdout

def tree(ref, cwd=ROOT):
    result={}
    for row in git('ls-tree','-rz',ref,cwd=cwd).split(b'\0')[:-1]:
        meta,p=row.split(b'\t',1); mode,_,oid=meta.decode().split(); result[p.decode()]=(mode,oid)
    return result

def scan(path,raw):
    found={k for k,r in RX.items() if r.search(path)}
    if b'\0' in raw: return found|{'opaque'}
    try: txt=raw.decode('utf-8-sig')
    except UnicodeError:return found|{'opaque'}
    found.update(k for k,r in RX.items() if k!='credential-file' and r.search(txt))
    if path.startswith(('input/agent-app/', 'third-party/')) or '/thirdparty/' in path: found.add('provenance-review')
    return found

def selftest():
    fixtures={'host-path':'/home/'+'sample'+'/x', 'lan-address':'.'.join(['192','168','23','45']),
              'device-selector':'serial='+repr('demo-device'), 'credential-like':'SESSDATA='+repr('dummy-only'),
              'principal-like':str(10**8+7),'legacy-binding':'BotRegistry.get('+repr('demo')+')'}
    for k,v in fixtures.items(): require(k in scan('sample.mjs',v.encode()))
    require(not scan('sample.mjs',b'const enabled = true;') and 'opaque' in scan('x',b'\0') and 'credential-file' in scan('.env',b''))

def audit():
    base=git('rev-parse','origin/main').decode().strip(); head=git('rev-parse','HEAD').decode().strip()
    require(git('merge-base',base,head).decode().strip()==base)
    commits=git('rev-list',base+'..'+head).decode().split(); old=tree(base); end=tree(head)
    delta=lambda a,b:{p:v for p,v in b.items() if a.get(p)!=v}
    seen={}; hist=set(); tip=set(delta(old,end).items())
    for c in commits: hist.update(delta(old,tree(c)).items())
    index={}
    for row in git('ls-files','--stage','-z').split(b'\0')[:-1]:
        meta,p=row.split(b'\t',1); mode,oid,stage=meta.decode().split(); require(stage=='0');index[p.decode()]=(mode,oid)
    staged=set(delta(end,index).items()); allrows=hist|tip|staged
    oids=sorted({oid for _,(m,oid) in allrows if m in ('100644','100755')})
    # Batch once; parse by exact byte length (including non-text input), not newlines.
    from io import BytesIO
    stream=BytesIO(git('cat-file','--batch',data=''.join(x+'\n' for x in oids).encode()))
    for oid in oids:
        name,kind,size=stream.readline().split();require(name.decode()==oid and kind==b'blob');raw=stream.read(int(size));require(stream.read(1)==b'\n');seen[oid]=raw
    def flags(p,v):return scan(p,seen[v[1]]) if v[1] in seen else {'nonregular'}
    def report(label,rows):
        counts=collections.Counter(k for f in rows for k in f); print(label,'entries='+str(len(rows)),dict(sorted(counts.items())));return bool(counts)
    print('local_commits='+str(len(commits)),'net_changed_paths='+str(len(set(old)^set(end))+sum(old[p]!=end[p] for p in old.keys()&end.keys())))
    blocked=False
    for label,rows in [('history-path-versions',hist),('tip-changed-blobs',tip),('index-changed-blobs',staged)]:blocked |= report(label,[flags(p,v) for p,v in rows])
    work=[]
    for raw in git('diff-files','--no-renames','--name-only','-z').split(b'\0')[:-1]:
        p=raw.decode(); f=ROOT/p
        if not f.exists() and not f.is_symlink():continue
        if any(x.is_symlink() or (getattr(x.lstat(),'st_file_attributes',0)&0x400) for x in (f,*f.parents) if x!=ROOT and ROOT in x.parents) or not stat.S_ISREG(f.lstat().st_mode):work.append({'nonregular'});continue
        work.append(scan(p,f.read_bytes()))
    blocked |= report('worktree-changed-files',work)
    notice_ok=all(p in end and end[p]==old.get(p) for p in NOTICES);print('baseline-license-and-notices-unchanged='+str(notice_ok))
    # Unreviewed files, metadata and old snapshots cannot be implicitly authorized by a negative scan.
    exact=all(p in ALLOW and v[0]=='100644' and hashlib.sha256(seen[v[1]]).hexdigest()==ALLOW[p] for p,v in hist|staged)
    # This mode never clears unpublished commit metadata or staging changes for a push.
    return 1 if commits or blocked or not notice_ok or not exact or work or index!=end or old!=end else 0

def export():
    require(git('rev-parse','origin/main').decode().strip()==BASE)
    source=tree('HEAD'); base=tree(BASE); payload={}
    for p,digest in ALLOW.items():
        mode,oid=source[p];require(mode=='100644' and p not in base);raw=git('cat-file','blob',oid)
        require(hashlib.sha256(raw).hexdigest()==digest)
        flags=scan(p,raw)
        # Only this immutable negative-test blob has one reviewed, deliberately invalid deviceId.
        # Any byte change, extra category, or second occurrence still blocks export.
        if p=='test/bili-client.test.mjs' and digest=='bb97cd351cd9ffe0e24697a261a70500ca39244e2e4198a959db4bdab7db7527' and len(RX['machine-identity'].findall(raw.decode()))==1:
            flags.discard('machine-identity')
        require(not flags);payload[p]=raw
    scratch=ROOT/'.tmp'; scratch.mkdir(exist_ok=True); require(not scratch.is_symlink() and not getattr(scratch.lstat(),'st_file_attributes',0)&0x400)
    target=Path(tempfile.mkdtemp(prefix='public-source-',dir=scratch));g=lambda *a,**kw:git(*a,cwd=target,**kw)
    g('init','--quiet','--template=');g('fetch','--no-tags','--no-write-fetch-head',str(ROOT),BASE);g('read-tree',BASE)
    for p,b in payload.items():
        oid=g('hash-object','-w','--stdin',data=b).decode().strip();g('update-index','--add','--cacheinfo','100644,'+oid+','+p)
    t=g('write-tree').strip().decode(); commit=g('-c','user.name=Source Review','-c','user.email=review@example.invalid','commit-tree',t,'-p',BASE,'-m','Add reviewed standalone Bilibili client and offline tests').decode().strip()
    require(g('rev-list','--parents','-n1',commit).decode().split()==[commit,BASE]);actual=tree(commit,target)
    require(set(actual)-set(base)==set(ALLOW) and all(actual.get(k)==v for k,v in base.items()))
    for p in ALLOW: require(g('cat-file','blob',actual[p][1])==payload[p]);
    private=git('rev-list',BASE+'..HEAD').splitlines()
    if private:
        probes=g('cat-file','--batch-check',data=b'\n'.join(private)+b'\n').splitlines()
        require(probes==[oid+b' missing' for oid in private])
    require(not g('remote').strip());g('update-ref','refs/heads/public-candidate',commit);g('symbolic-ref','HEAD','refs/heads/public-candidate');g('read-tree','--reset','-u',commit)
    print('PASS reviewed delta only; single public-base parent; no configured remote;',target.relative_to(ROOT).as_posix(),commit[:12]);return 0

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('mode',choices=['audit','export','self-test'],default='audit',nargs='?');args=parser.parse_args()
    try:
        selftest()
        if args.mode=='self-test':print('PASS synthetic positive and negative controls');sys.exit(0)
        sys.exit(audit() if args.mode=='audit' else export())
    except Exception:
        print('ERROR: gate could not finish; no clearance (diagnostics suppressed)',file=sys.stderr);sys.exit(2)
