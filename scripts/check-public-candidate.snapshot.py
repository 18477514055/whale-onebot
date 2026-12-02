"""Local one-commit product SOURCE candidate, not a binary/source distribution approval."""
import hashlib,json,runpy,sys,tempfile
from pathlib import Path
G=runpy.run_path(str(Path(__file__).with_name('check-public-candidate.py')));root=G['ROOT'];git=G['git'];must=G['require'];base=G['BASE'];sha=lambda b:hashlib.sha256(b).hexdigest()
def frozen(f,pin):
    must(f.resolve()==f and f.is_file());b=f.read_bytes();must(sha(b)==pin);return b
def main():
    must(git('rev-parse','origin/main').strip().decode()==base and len(sys.argv)==2);d=Path(sys.argv[1]).resolve();tmp=root/'.tmp';must(d.parent==tmp and d.name.startswith('product-source-review-') and tmp.resolve()==tmp);files={}
    pins=json.loads(frozen(root/'scripts/check-public-candidate.inputs.json','af6dcf2b135d4b16d74103eb968a053c2ba00b93118476025ed3c2ec1e638369'))
    for p,h in pins.items():files[p]=frozen(root/p,h)
    for name,pin,prefix in [('app','fffe7a143b7bbb6e9cdfa4a88f26ca404e51e9bbc281be9284bd6967868ecf6f','input/agent-app/'),('protocol','e8632534a8c80b47889a44f6385135a34a1d0b2bd33d102ff7abcf87d180d307','')]:
        b=frozen(d/(name+'-manifest.json'),pin);files['release-inputs/'+name+'-manifest.json']=b
        for p,h in json.loads(b)['files'].items():must(prefix+p not in files);files[prefix+p]=frozen(d/name/p,h)
    target=Path(tempfile.mkdtemp(prefix='product-public-base-',dir=tmp));g=lambda *a,**kw:git(*a,cwd=target,**kw);g('init','--quiet','--template=');g('fetch','--no-tags','--no-write-fetch-head',str(root),base);g('read-tree',base);baseline=G['tree'](base);expected=baseline.copy();updates=[]
    for p,b in sorted(files.items()):
        oid=g('hash-object','-w','--stdin',data=b).strip().decode();mode=baseline.get(p,('100644',None))[0];must(mode in ('100644','100755'));expected[p]=(mode,oid);updates.append((mode+' '+oid+'\t'+p+'\0').encode())
    g('update-index','-z','--index-info',data=b''.join(updates));t=g('write-tree').strip().decode();c=g('-c','user.name=Source Review','-c','user.email=review@example.invalid','commit-tree',t,'-p',base,'-m','Stage reviewed modular product sources for offline verification').decode().strip();must(G['tree'](c,target)==expected);must(g('rev-list','--parents','-n1',c).decode().split()==[c,base] and not g('remote'));private=git('rev-list',base+'..HEAD').splitlines();must(g('cat-file','--batch-check',data=b'\n'.join(private)+b'\n').splitlines()==[oid+b' missing' for oid in private]);g('update-ref','refs/heads/public-candidate',c);g('symbolic-ref','HEAD','refs/heads/public-candidate');g('read-tree','--reset','-u',c);print('PASS; target',target.relative_to(root).as_posix(),c,'selected',len(files),'result tree',len(expected),'private history objects',0)
if __name__=='__main__':
    try:main()
    except Exception:print('ERROR: source drift or incomplete snapshot; do not use',file=sys.stderr);sys.exit(2)
