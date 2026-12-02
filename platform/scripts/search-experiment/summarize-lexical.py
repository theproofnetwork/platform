"""Summarize paired known-target results and export per-query ranks for review."""
import collections
import csv
import json
import pathlib
import random
import sys

root = pathlib.Path(sys.argv[1])
by_group = collections.defaultdict(list)
raw = []
for variant in ('authored', 'formal'):
    rows = json.loads((root / f'relevance-{variant}.json').read_text())
    pairs = collections.defaultdict(dict)
    for row in rows:
        pairs[row['i']][row['mode']] = row
        raw.append({
            key: row[key] for key in ('variant', 'i', 'category', 'mode', 'actual', 'rank', 'target', 'normalized')
        } | {'returned': len(row['results']), 'first': next(iter(row['results']), '')})
    for pair in pairs.values():
        assert pair.keys() == {'keyword', 'bm25'}, pair.keys()
        category = pair['keyword']['category']
        by_group[variant, category].append(pair)
        if pair['keyword']['target'] is not None:
            by_group[variant, 'positive_total'].append(pair)

summary = []
for (variant, category), pairs in by_group.items():
    result = {'variant': variant, 'category': category, 'queries': len(pairs)}
    for mode in ('keyword', 'bm25'):
        rows = [p[mode] for p in pairs]
        ranks = [r['rank'] for r in rows if r['rank'] is not None]
        result[mode] = {
            'top1': ranks.count(1) if ranks else None,
            'top10': sum(0 < rank <= 10 for rank in ranks) if ranks else None,
            'top20': sum(rank > 0 for rank in ranks) if ranks else None,
            'mrr20': sum(1 / rank for rank in ranks if rank) / len(ranks) if ranks else None,
            'empty': sum(not r['results'] for r in rows),
            'avg_results': sum(len(r['results']) for r in rows) / len(rows),
            'fallbacks': sum(r['actual'] != mode for r in rows),
        }
    if category == 'paraphrase':
        differences = [int(p['bm25']['rank'] > 0) - int(p['keyword']['rank'] > 0) for p in pairs]
        rng = random.Random(26)
        samples = sorted(sum(rng.choices(differences, k=len(differences))) / len(differences) for _ in range(10000))
        result['recall20_paired_bootstrap_95'] = [samples[250], samples[9749]]
    summary.append(result)

with (root / 'query-ranks.csv').open('w', newline='') as file:
    writer = csv.DictWriter(file, fieldnames=list(raw[0]), lineterminator='\n')
    writer.writeheader()
    writer.writerows(raw)
(root / 'relevance-summary.json').write_text(json.dumps(summary, indent=2) + '\n')
print(json.dumps(summary, indent=2))
