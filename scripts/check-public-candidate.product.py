"""Internal clean-room RC preparation. Never extracts ZIPs to disk; writes reviewed inputs only."""
import hashlib,io,json,re,runpy,sys,tempfile,zipfile
from pathlib import Path, PurePosixPath
G=runpy.run_path(str(Path(__file__).with_name('check-public-candidate.py'))); root=G['ROOT']; git=G['git']; must=G['require']; tmp=root/'.tmp'
SRC='d78468945cfd0b97997e8343e0073a2b8aeb7a9c'
ZIP={'core':'1612e015d958f68c5418eddc400749ddacb39115dff7dd1e10ce38e3c7155cbd','qq':'54f7b91d47bd4e7e4f22e284749444dc2b80a467891dc2b70f6340865ddb1a6a','bilibili':'fef18422338809fece7e4fd91cd20a1e743f9ebed8755389a3bba1e93611620e'}
UP='fd870b15e21f0f35f5526278b2eab897a67db5a4834f110f4b297f7d6697a108'
def sha(b):return hashlib.sha256(b).hexdigest()
def archive(p,h):
    must(not p.is_symlink() and p.resolve()==p and p.stat().st_size<64<<20);b=p.read_bytes();must(sha(b)==h);return zipfile.ZipFile(io.BytesIO(b))
def emit(base,name,files):
    for p,b in files.items():
        must(not PurePosixPath(p).is_absolute() and all(re.fullmatch(r'[\w.-]+',s) and s not in ['.','..'] for s in p.split('/')))
        f=base/name/p;f.parent.mkdir(parents=True,exist_ok=True);f.write_bytes(b)
    b=(json.dumps({'schemaVersion':1,'files':{p:sha(b) for p,b in files.items()}},sort_keys=True,separators=(',',':'))+'\n').encode(); (base/(name+'-manifest.json')).write_bytes(b);print(name,len(files),sha(b))
def main():
    must(tmp.resolve()==tmp); ref=archive(tmp/'public-agent-upstream-fixed.zip',UP); prefix=ref.namelist()[0]; pubs=set(ref.namelist());app={};N=lambda b:b.replace(b'\r\n',b'\n');
    for k,h in ZIP.items():
        z=archive(tmp/'bot-release-v1.1.0-rc.1'/('bot-'+k+'-1.1.0-rc.1.zip'),h); paths=z.namelist();must(len(paths)==len(set(paths))); manifest=json.loads(z.read('manifest.json'))['files'];must(set(paths)=={'manifest.json'}|{'payload/'+p for p in manifest})
        for p,d in manifest.items():
            raw=z.read('payload/'+p);must(sha(raw)==d and p not in app);app[p]=N(raw)
    guard='src/onebot/local-account-guard.js';acct=re.search(rb"EXPECTED_ACCOUNT_ID = '(\d+)'",app[guard])[1];legacy=re.search(rb'Bot owner=BotRegistry\.get\("([^"]+)"',git('show',SRC+':android/app/src/com/whaleonebot/ui/BotRegistry.java'))[1]
    must(acct!=legacy and len(acct)>=6)
    # No implicit owner, no access to the installed user's old config or memories.
    # Explicit per-binding QQ/Bili validation remains untouched.
    app[guard]=app[guard].replace(b"'"+acct+b"'",b'null').replace(b'const matches = (obj, field) => obj &&',b'const matches = (obj, field) => expected !== null && obj &&')
    must(b'expected !== null && obj &&' in app[guard]);p='src/onebot/local-notify-guard.js';app[p]=app[p].replace(b'if (identity !== EXPECTED_ACCOUNT_ID && identity !== Number(EXPECTED_ACCOUNT_ID))',b'if (EXPECTED_ACCOUNT_ID === null || (identity !== EXPECTED_ACCOUNT_ID && identity !== Number(EXPECTED_ACCOUNT_ID)))');must(b'EXPECTED_ACCOUNT_ID === null ||' in app[p]);
    p='src/binding-supervisor.mjs';app[p],n=re.subn(rb'  if \(companion\) \{\n.*?\n  \}',b"  if (companion) throw Error('Private legacy enrollment is not available in this distribution');",app[p],count=1,flags=re.S);must(n==1)
    app['src/core/legacy-companion.js']=b"export function projectLegacyCompanion() { throw Error('Private legacy enrollment is not available'); }\n"
    p='src/memory/legacy-companion-read.js';app[p],n=re.subn(rb'function primary\(\) \{.*?\n\}',b'function primary() { return null; }',app[p],count=1,flags=re.S);must(n==1)
    app['src/llm/local-prompt.js']=b"// No installation-specific persona or support link.\nexport function extractSupportUrl(){return '';}\nexport function buildLocalPromptLines(){return [];}\n"
    app['src/llm/local-prompt-segments.js']=b'// Local private persona projections are not distributed.\nexport function renderLocalMemorySegments(){return [];}\n'
    # Restore public UI examples instead of shipping nonpublic sample account values.
    fixed_examples=('ui/pages/chat.js','ui/pages/settings.js','ui/status-refresh.js')
    for p in fixed_examples:app[p]=N(ref.read(prefix+p))
    # Exact unchanged provenance required for ALL role and skill templates.
    templates=[p for p in app if p.startswith(('roles/','skills/'))];must(all(app[p]==N(ref.read(prefix+p)) for p in templates));print('verified-upstream-role-skill-files',len(templates))
    for p,b in list(app.items()):
        public=N(ref.read(prefix+p)) if prefix+p in pubs else b''
        if b==public:continue
        txt=b.decode();clean=[]
        for line in txt.splitlines(keepends=True):
            if (G['RX']['host-path'].search(line) or re.search(r'(?<!\w)\d{6,13}(?!\w)',line)) and line.lstrip().startswith(('//','*','#','<!--')) and not re.search('copyright|license|spdx',line,re.I):
                # Only content-free single-line comments and block-comment interior lines.
                if line.lstrip().startswith('//'):line='// Distribution source.\n'
                elif line.lstrip().startswith('*') and '*/' not in line:line=' *\n'
            clean.append(line)
        app[p]=''.join(clean).encode();must(not G['RX']['host-path'].search(app[p].decode()))
    # Reject residual known private principals and conventional billable tokens rather than masking them.
    key=re.compile(rb'(?i)(?:sk-[a-z0-9_-]{20,}|github_pat_\w{30,}|ghp_\w{20,}|AKIA[A-Z0-9]{16}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)')
    must(not any(acct in b or legacy in b or key.search(b) for b in app.values()))
    source=G['tree'](SRC);paths=[p for p in source if p.startswith('src/platforms/bilibili/') or p in ('src/segments.mjs','src/transport/server.mjs','LICENSE','THIRD_PARTY_NOTICES.md')];proto={p:git('cat-file','blob',source[p][1]) for p in paths}
    for p,b in proto.items():must(not(acct in b or legacy in b or key.search(b) or G['RX']['host-path'].search(b.decode())))
    base=Path(tempfile.mkdtemp(prefix='product-source-review-',dir=tmp));emit(base,'app',app);emit(base,'protocol',proto);print(base.relative_to(root).as_posix());return base
if __name__=='__main__':
    try:main()
    except Exception:print('ERROR: input drift, review mismatch, or incomplete output; do not use',file=sys.stderr);sys.exit(2)
