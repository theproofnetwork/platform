"""Compute known-target metrics and export a blinded relevance-judging pool.
No claim that other results are irrelevant: labels identify one source declaration.
"""
import csv, hashlib, json, pathlib, sys
import numpy as np
out=pathlib.Path(sys.argv[1]);docs=json.loads((out/'corpus.json').read_text());queries=json.loads((out/'queries.json').read_text());ids={d['id']:i for i,d in enumerate(docs)}
rows=[];rankings={};rranks={}
def protect(rank,q):
 exact=[i for i,d in enumerate(docs) if d['name'].lower()==q['text'].lower()]
 return exact+[int(i) for i in rank if i not in exact]
def fusion(a,b):
 s={}
 for ls in [a,b]:
  for i,x in enumerate(ls[:100]):s[int(x)]=s.get(int(x),0)+1/(60+i+1)
 return sorted(s,key=lambda x:(-s[x],docs[x]['id']))
for variant in ['formal','authored']:
 lexical=json.loads((out/f'bm25-{variant}.json').read_text()); systems={'bm25':lexical}
 for model in ['qwen','m3','small']:
  raw=np.load(out/f'{model}-{variant}.npz')['ranks'].tolist()
  systems[model]=[protect(r,q) for r,q in zip(raw,queries)]
  systems[model+'+bm25']=[protect(fusion(a,b),q)for a,b,q in zip(lexical,raw,queries)]
 for system,ranks in systems.items():
  key=variant+'/'+system;rankings[key]=ranks
  positions=np.array([r.index(ids[q['target']])+1 if ids[q['target']] in r else 100000 for r,q in zip(ranks,queries)])
  rranks[key]=positions
  for category in ['all','paraphrase','copied_docstring','identifier','formal_fragment']:
   p=positions[[i for i,q in enumerate(queries)if category=='all'or q['category']==category]]
   rows.append({'variant':variant,'system':system,'category':category,'n':len(p),'hit1':float(np.mean(p<=1)),'hit10':float(np.mean(p<=10)),'hit20':float(np.mean(p<=20)),'mrr100':float(np.mean(np.where(p<=100,1/p,0))),'ndcg10':float(np.mean(np.where(p<=10,1/np.log2(p+1),0)))})
with (out/'metrics.csv').open('w')as f:
 w=csv.DictWriter(f,fieldnames=list(rows[0]),lineterminator="\n");w.writeheader();w.writerows(rows)
# Paired bootstrap on the small exploratory paraphrase set, not a tuned holdout.
indices=[i for i,q in enumerate(queries)if q['category']=='paraphrase'];rng=np.random.default_rng(26);samples=rng.integers(0,len(indices),(10000,len(indices)));comparisons=[]
for variant in ['formal','authored']:
 for model in ['qwen','m3','small','qwen+bm25','m3+bm25','small+bm25']:
  delta=(rranks[variant+'/'+model][indices]<=20).astype(float)-(rranks[variant+'/bm25'][indices]<=20)
  ci=np.percentile(delta[samples].mean(axis=1),[2.5,97.5]);comparisons.append({'variant':variant,'system':model,'hit20_delta':float(delta.mean()),'ci95':ci.tolist()})
(out/'bootstrap.json').write_text(json.dumps(comparisons,indent=2))
# Blind system identity, retain source IDs so a reviewer can inspect assumptions/context.
with (out/'judging-pool.csv').open('w')as f:
 w=csv.writer(f,lineterminator="\n");w.writerow(['query_id','query','candidate_id','statement','authored_description','relevance_0_to_3'])
 for qi in indices:
  pool={ids[queries[qi]['target']]}
  for ranks in rankings.values():pool.update(ranks[qi][:5])
  for i in sorted(pool,key=lambda i:hashlib.sha256(f'{qi}/{i}/blind'.encode()).hexdigest()):
   d=docs[i];w.writerow([qi,queries[qi]['text'],d['id'],d['statement'],d['description'],''])
requests=[json.loads(line) for line in (out/'requests.jsonl').read_text().splitlines()]
usage={}
for model in ['qwen','m3','small']:
 r=[r for r in requests if r['model']==model];lat=[x['seconds']for x in r if x['query']and x['count']==1]
 neurons=sum((x.get('usage')or{}).get('neurons',0)for x in r)
 usage[model]={'requests':len(r),'texts':sum(x['count']for x in r),'reported_tokens':sum((x.get('usage')or{}).get('prompt_tokens',0)for x in r),'reported_neurons':neurons,'neuron_cost_before_free_usd':neurons*.011/1000 if any('neurons' in (x.get('usage')or{}) for x in r) else None,'token_cost_estimate_usd':sum((x.get('usage')or{}).get('prompt_tokens',0)for x in r)*{'qwen':.012,'m3':.012,'small':.020251}[model]/1e6 if any('prompt_tokens' in (x.get('usage')or{}) for x in r) else None,'usage_missing_calls':sum(not x.get('usage')for x in r),'successful_call_cost_upper_bound_usd':sum(x['upper_bound_usd']for x in r),'single_query_n':len(lat),'single_query_p50_seconds':float(np.median(lat))if lat else None,'single_query_p95_seconds':float(np.percentile(lat,95))if lat else None}
(out/'usage.json').write_text(json.dumps(usage,indent=2))
(out/'rankings.json').write_text(json.dumps(rankings))
print(json.dumps({'paraphrase':[r for r in rows if r['category']=='paraphrase'],'usage':usage},indent=2))
