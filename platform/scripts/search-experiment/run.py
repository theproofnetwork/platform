"""Live Workers AI pilot. Credentials only from environment; vectors cached outside git.
Usage: python run.py OUTPUT [--smoke]. Requires numpy. Spend guard is conservative
UTF-8 byte token upper bound at published rates, including every attempted retry.
"""
import concurrent.futures, hashlib, json, math, os, pathlib, sys, threading, time
import urllib.request, urllib.error
import numpy as np
from zipfile import BadZipFile
OUT = pathlib.Path(sys.argv[1]); SMOKE = '--smoke' in sys.argv
ACCOUNT = os.environ['CLOUDFLARE_ACCOUNT_ID']; TOKEN = os.environ['CLOUDFLARE_API_TOKEN']
MODELS = {'qwen':('@cf/qwen/qwen3-embedding-0.6b',1024,.012), 'm3':('@cf/baai/bge-m3',1024,.012), 'small':('@cf/baai/bge-small-en-v1.5',384,.0203)}
INSTRUCTION='Retrieve the mathematical statement described by this query.'
lock=threading.Lock(); reserved=0.; records=[]
cache=OUT/'cache';cache.mkdir(exist_ok=True)
# Account usage is recorded per successful API call; cache hits never call the provider.
def embedding(model,texts,query=False):
 global reserved
 name,dim,rate=MODELS[model]
 if model=='qwen': payload={'queries' if query else 'documents':texts}; payload.update({'instruction':INSTRUCTION} if query else {})
 else: payload={'text':[('Represent this sentence for searching relevant passages: '+t if model=='small' and query else t) for t in texts]}; payload.update({'pooling':'cls'} if model=='small' else {})
 key=hashlib.sha256(json.dumps([name,payload],sort_keys=True).encode()).hexdigest(); target=cache/(key+'.npz')
 if target.exists():
  try:
   with np.load(target) as cached:return cached['vectors']
  except (OSError, ValueError, BadZipFile):target.unlink(missing_ok=True)
 bound=(sum(len(t.encode())+32 for t in texts)+len(INSTRUCTION)*len(texts) if query else sum(len(t.encode())+32 for t in texts))*rate/1e6
 for attempt in range(3):
  with lock:
   if reserved+bound>1: raise RuntimeError('Conservative $1 attempt budget exceeded')
   reserved+=bound
  start=time.monotonic(); req=urllib.request.Request('https://api.cloudflare.com/client/v4/accounts/'+ACCOUNT+'/ai/run/'+name,data=json.dumps(payload).encode(),headers={'Authorization':'Bearer '+TOKEN,'Content-Type':'application/json'})
  try:
   with urllib.request.urlopen(req,timeout=60) as r: body=json.load(r)
   result=body.get('result') or {}; data=np.array(result.get('data'),dtype=np.float32)
   if not body.get('success') or data.shape!=(len(texts),dim) or not np.isfinite(data).all(): raise RuntimeError('Invalid embedding response: '+str(body.get('errors')))
   norms=np.linalg.norm(data,axis=1,keepdims=True)
   if (norms==0).any():raise RuntimeError('Zero embedding')
   data/=norms
   event={'model':model,'query':query,'count':len(texts),'seconds':time.monotonic()-start,'usage':result.get('usage'),'upper_bound_usd':bound,'cache_key':key}
   with lock:
    records.append(event)
    with (OUT/'requests.jsonl').open('a') as f:f.write(json.dumps(event)+'\n')
   temporary=cache/(key+'.'+str(threading.get_ident())+'.tmp.npz')
   np.savez_compressed(temporary,vectors=data)
   temporary.replace(target)
   return data
  except urllib.error.HTTPError as e:
   body=json.load(e)
   if e.code not in [429,500,502,503,504] or attempt==2:raise RuntimeError(f'{model} HTTP {e.code}: {body.get("errors")}') from None
  except (TimeoutError,urllib.error.URLError):
   if attempt==2:raise
  time.sleep(2**attempt)
 raise RuntimeError('Retries exhausted')
if SMOKE:
 for model in MODELS:
  a=embedding(model,['Every natural number greater than one has a prime divisor.'])
  b=embedding(model,['Find a prime factor of a positive integer.'],True)
  print(json.dumps({'model':model,'shape':list(a.shape),'cosine':float(a[0]@b[0])}),flush=True)
 sys.exit(0)
docs=json.loads((OUT/'corpus.json').read_text());queries=json.loads((OUT/'queries.json').read_text())
if '--latency' in sys.argv:
 for model in MODELS:
  for q in queries[:20]:embedding(model,[q['text']],True)
  print(model,'single query latency probes complete',flush=True)
 sys.exit(0)
for model in MODELS:
 for variant in ['formal','authored']:
  texts=[d[variant] for d in docs]; batches=[texts[i:i+64] for i in range(0,len(texts),64)]
  with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
   vectors=[]
   for i,v in enumerate(pool.map(lambda t:embedding(model,t),batches)):
    vectors.append(v)
    if i%25==0: print(model,variant,'batches',i+1,'/',len(batches),flush=True)
  matrix=np.concatenate(vectors)
  qv=np.concatenate([embedding(model,[q['text'] for q in queries[i:i+32]],True) for i in range(0,len(queries),32)])
  started=time.monotonic();scores=qv@matrix.T
  ranks=np.argsort(-scores,axis=1,kind='stable')[:,:100]
  np.savez_compressed(OUT/f'{model}-{variant}.npz',ranks=ranks,scores=np.take_along_axis(scores,ranks,axis=1))
  print(json.dumps({'model':model,'variant':variant,'scoring_seconds':time.monotonic()-started,'attempt_cost_upper_usd':reserved}),flush=True)
print('complete',flush=True)
