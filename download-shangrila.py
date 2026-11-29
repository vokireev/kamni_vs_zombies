import concurrent.futures, hashlib, json, os, shutil, time, urllib.request
from pathlib import Path
from urllib.parse import quote
root=Path(__file__).resolve().parent
stage=root/'runtime/shangrila-stage'; pack=stage/'pack'; pack.mkdir(parents=True,exist_ok=True)
man=json.load(open(root/'assets.shangrila.json'));
for entry in man['files']:
 if entry.get('fallback'):
  fb=entry.pop('fallback'); entry.update(fb); entry.pop('opus',None)
kino=json.load(open(root/'web/kino/manifest.json')); existing={e['sha256']:e['path'] for e in kino['files']}
def digest(p):
 h=hashlib.sha256()
 with p.open('rb') as f:
  for c in iter(lambda:f.read(1024*1024), b''): h.update(c)
 return h.hexdigest()
def run(e):
 p=pack/e['path']; p.parent.mkdir(parents=True,exist_ok=True)
 if p.exists() and p.stat().st_size==e['size'] and digest(p)==e['sha256']: return ('verified',e['path'])
 src=root/'web/kino/pack'/existing.get(e['sha256'],'__none__')
 if src.is_file() and src.stat().st_size==e['size'] and digest(src)==e['sha256']:
  shutil.copyfile(src,p);return ('reused',e['path'])
 url='https://vel.gg/bsz/shangrila/pack/'+quote(e['path'],safe='/'); temp=p.with_name('.'+p.name+'.tmp')
 if temp.is_file() and temp.stat().st_size==e['size'] and digest(temp)==e['sha256']:
  os.replace(temp,p);return ('recovered',e['path'])
 for attempt in range(4):
  try:
   req=urllib.request.Request(url,headers={'User-Agent':'Mozilla/5.0','Accept-Encoding':'identity'})
   with urllib.request.urlopen(req,timeout=90) as r, temp.open('wb') as f: shutil.copyfileobj(r,f,1024*1024)
   if temp.stat().st_size!=e['size'] or digest(temp)!=e['sha256']: raise ValueError('integrity mismatch')
   os.replace(temp,p);return ('downloaded',e['path'])
  except Exception as ex:
   if attempt==3: return ('ERROR',e['path']+': '+str(ex))
   time.sleep(2**attempt)
items=man['files']+man.get('streams',[])
with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
 failures=[]
 for result in pool.map(run,items):
  print(*result,flush=True)
  if result[0]=='ERROR': failures.append(result[1])
if failures: raise SystemExit('Download failed: '+str(failures))
man['version']=hashlib.sha256(json.dumps(man['files'],sort_keys=True).encode()).hexdigest()
(stage/'manifest.json').write_text(json.dumps(man,indent=1)+'\n')
print('ALL VERIFIED',flush=True)
