/**
 * The fade of the book, simulated (issue #219, `specs/market-maker.md` section 7.1): while real resting orders hold the
 * depth the market needs, the maker steps out of the band around the price, and steps back in when they are gone.
 * This script answers, with synthetic populations of resting orders and a Bayesian price path, how often that flaps,
 * what a stale re-entry costs, how much of the creator's money is posted over time, and which band, hysteresis and
 * re-entry to choose.
 *
 *   npx tsx scripts/book-fade-sim.ts [paths]      # 500 paths of 30 days, hourly, by default; about 40 seconds
 *
 * Pure: no database, no import from `src`. The rule is implemented here from the spec, not taken from
 * `src/lib/book-fade.ts` (another branch builds that); read the model before the numbers:
 *
 * - **Price.** A hidden outcome, and signals that are right with probability `q` (0.52, 0.55 or 0.58 a path): the
 *   fair YES price is the posterior, a martingale. The book follows it at once (arbitrage), cut at 1% and 99%.
 * - **The maker** supplies depth `b_m` (`b*` = K / ln 2, K = 100, minus the real depth), sells YES as the price rises and
 *   buys it back as it falls: a move of the logit `x` by `dx` at depth `b` moves `b·dx` shares and `b·(softplus(x2) −
 *   softplus(x1))` credits (the LMSR's cost, so depths add and the maker's price is the book's). Its loss at the end
 *   is `shares sold · [YES] − cash`; the creator's K stays locked until then, a withdrawal refunds nothing.
 * - **Real depth.** Providers arrive at random, rest on both sides at 1 + Geometric(mean 3) ticks from the price for an
 *   exponential time, and re-quote as the price moves. `b_real(w) = 100·p(1−p)·S(w) / w` with `S(w)` the shares per
 *   side within `w` ticks: the `b` with the same price move a share (spec 7.1). The orders' own profit is not modelled.
 * - **The rule.** The maker is in or out. Out when the depth that has rested for the persistence time reaches
 *   `(1 + h)·b*`, in again when the depth now falls below `(1 − h)·b*` (`h` is the hysteresis). In, its depth is
 *   `max(floor, b* − b_real)`, lowered only on persistent depth and raised at once, and never more than the budget
 *   allows: the worst loss of what it holds plus what its posted levels can still lose stays within K (closed form,
 *   `cap`). Re-entering after the price moved while it was out: `old` re-posts the stale levels (arbitrageurs take them to
 *   the book, `b·KL` in expectation), `anchor` posts a fresh layer at the book's price (no stale cost, depth from what
 *   is left of K), `hybrid θ` takes `old` while `b·KL ≤ θ · (K − exposure)`.
 * - **The gradual rule** (`gradual`, owner Dec 5, what `src/lib/book-fade.ts` does): the maker quotes 100/75/50/25/0% of
 *   its depth `b*`, the whole side. Step `k` is reached when the rested depth is at least `k/4` of `(1 + h)·b*`, and left
 *   when the depth now falls below `k/4` of `(1 − h)·b*`, one step at a time. `flaps` counts the comebacks from all
 *   pulled; `steps` counts every step back in (a quarter re-quoted).
 * - **Left out:** noise traders (an LMSR's cash depends on the end state alone, so noise adds nothing here), fees, the
 *   tails (kept in the real thing), real depth being used up, and the real orders' own losses.
 */

// -- the market ---------------------------------------------------------------------------------------------------

const K = 100;
const B_STAR = K / Math.LN2;
const STEPS = 720;
const FLOOR = 0.1; // the share of b* the maker keeps posted while it is in
const X_END = Math.log(0.99 / 0.01);
const WIDTHS = [2, 5, 10, 20];
const PERSISTS = [0, 6, 12, 24];
const OFFSET_MEAN = 3;
const P_WITHIN_10 = 1 - (1 - 1 / (1 + OFFSET_MEAN)) ** 10;

const softplus = (x: number) => (x > 30 ? x : Math.log1p(Math.exp(x)));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const kl = (p: number, q: number) => p * Math.log(p / q) + (1 - p) * Math.log((1 - p) / (1 - q));

/** A seeded generator, so that every policy runs on the same worlds and the same orders. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface World {
  n: number;
  /** The fair logit after each step, per path. */
  x: Float64Array;
  outcome: Uint8Array;
}

function makeWorld(n: number, seed: number): World {
  const r = rng(seed);
  const x = new Float64Array(n * STEPS);
  const outcome = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    const yes = r() < 0.5;
    outcome[i] = yes ? 1 : 0;
    const q = [0.52, 0.55, 0.58][Math.floor(r() * 3)];
    const step = Math.log(q / (1 - q));
    let logit = 0;
    for (let t = 0; t < STEPS; t += 1) {
      if (r() < 0.2) logit += r() < q === yes ? step : -step;
      x[i * STEPS + t] = logit;
    }
  }
  return { n, x, outcome };
}

// -- real depth ---------------------------------------------------------------------------------------------------

interface Population {
  name: string;
  /** The depth at 10 ticks, on average, as a multiple of b*. */
  rho: number;
  /** How long a provider stays, in hours, and how big, in shares a side. */
  tau: number;
  mean: number;
  shape: 'flat' | 'bursty' | 'growing';
}

const POPULATIONS: Population[] = [
  { name: 'none', rho: 0, tau: 24, mean: 5, shape: 'flat' },
  { name: 'thin', rho: 0.5, tau: 48, mean: 15, shape: 'flat' },
  { name: 'hover', rho: 1, tau: 12, mean: 4, shape: 'flat' },
  { name: 'bursty', rho: 1, tau: 24, mean: 8, shape: 'bursty' },
  { name: 'growing', rho: 1, tau: 24, mean: 8, shape: 'growing' },
  { name: 'deep', rho: 2.5, tau: 72, mean: 8, shape: 'flat' },
];

/** Shares per side within each band, for each persistence: `[width][persist][path · STEPS + t]`. */
type Depth = Float32Array[][];

function makeDepth(pop: Population, n: number, seed: number): Depth {
  const r = rng(seed);
  const out: Depth = WIDTHS.map(() => PERSISTS.map(() => new Float32Array(n * STEPS)));
  // E[b_real(10)] = 2.5 · E[S(10)] at p = 1/2, and E[S(10)] = rate · tau · mean · P(offset ≤ 10).
  const rate = (pop.rho * B_STAR) / (2.5 * pop.tau * pop.mean * P_WITHIN_10);
  const sigma = 1;
  const poisson = (lambda: number) => {
    const limit = Math.exp(-lambda);
    let k = 0;
    let p = 1;
    do {
      k += 1;
      p *= r();
    } while (p > limit);
    return k - 1;
  };
  for (let i = 0; i < n; i += 1) {
    let live: { born: number; die: number; offset: number; size: number }[] = [];
    let on = r() < 0.5;
    for (let t = 0; t < STEPS; t += 1) {
      if (pop.shape === 'bursty' && r() < 1 / 96) on = !on;
      const scale = pop.shape === 'bursty' ? (on ? 1.8 : 0.2) : pop.shape === 'growing' ? (2 * t) / STEPS : 1;
      for (let a = poisson(rate * scale); a > 0; a -= 1) {
        const normal = Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
        live.push({
          born: t,
          die: t + Math.ceil(-Math.log(1 - r()) * pop.tau),
          offset: 1 + Math.floor(Math.log(1 - r()) / Math.log(1 - 1 / (1 + OFFSET_MEAN))),
          size: Math.exp(Math.log(pop.mean) - sigma ** 2 / 2 + sigma * normal),
        });
      }
      live = live.filter((o) => o.die > t);
      for (const o of live) {
        for (let w = 0; w < WIDTHS.length; w += 1) {
          if (o.offset > WIDTHS[w]) continue;
          for (let k = 0; k < PERSISTS.length; k += 1) {
            if (t - o.born >= PERSISTS[k]) out[w][k][i * STEPS + t] += o.size;
          }
        }
      }
    }
  }
  return out;
}

// -- the maker and its budget ---------------------------------------------------------------------------------------

/**
 * The most depth the maker may post at the book price `xb` so that its worst loss, if the book then ran to 99% or
 * 1% either way, stays within K, counting a jump from the stale price `xm` first. Every term is linear in the depth.
 * `sigma` is the YES shares it has sold net, `cash` what it has taken in net.
 */
function cap(sigma: number, cash: number, xb: number, xm: number): number {
  const ay = sigma - cash; // its loss if YES wins
  const an = -cash; // its loss if NO wins
  const jy = xb - xm - (softplus(xb) - softplus(xm));
  const jn = -(softplus(xb) - softplus(xm));
  const upDx = X_END - xb;
  const upSp = softplus(X_END) - softplus(xb);
  const dnDx = xb + X_END;
  const dnSp = softplus(xb) - softplus(-X_END);
  let b = Infinity;
  for (const [a0, a1] of [
    [ay, jy + upDx - upSp],
    [an, jn - upSp],
    [ay, jy - dnDx + dnSp],
    [an, jn + dnSp],
  ]) {
    if (a1 > 1e-12) b = Math.min(b, (K - a0) / a1);
  }
  return Math.max(0, b);
}

interface Policy {
  name: string;
  fade: boolean;
  /** The band in ticks, and how long depth must have rested to fade out, in hours. */
  w: number;
  persist: number;
  h: number;
  reentry: 'old' | 'anchor' | number;
  /** The gradual rule: steps of a quarter of b*, the whole side. */
  gradual?: boolean;
}

interface Metrics {
  flaps: number; // re-entries a path
  steps: number; // steps back in a path (gradual: a quarter each; in-or-out: a whole re-entry each)
  outShare: number; // of the time out
  stale: number; // expected cost of a stale re-entry, credits
  staleTotal: number; // a path, credits
  staleMax: number; // the largest single one on any path, credits
  posted: number; // mean posted reserve, of K
  committed: number; // mean exposure + posted, of K
  decile: number[]; // posted reserve by tenth of the life, of K
  spent: number; // loss, of K (negative: a gain)
  worst: number; // the worst loss on any path, of K
  makerDepth: number; // of b*
  shortfall: number; // time the depth for a 10-tick move was under 0.8 b*
  maxCommit: number; // exposure + posted, of K: never above 1
}

function run(world: World, depth: Depth, p: Policy): Metrics {
  const wi = WIDTHS.indexOf(p.w);
  const pi = PERSISTS.indexOf(p.persist);
  const now = depth[wi][0];
  const kept = depth[wi][pi];
  const ten = depth[WIDTHS.indexOf(10)][0];
  const m: Metrics = {
    flaps: 0,
    steps: 0,
    outShare: 0,
    stale: 0,
    staleTotal: 0,
    staleMax: 0,
    posted: 0,
    committed: 0,
    decile: new Array<number>(10).fill(0),
    spent: 0,
    worst: -Infinity,
    makerDepth: 0,
    shortfall: 0,
    maxCommit: 0,
  };
  let staleN = 0;
  for (let i = 0; i < world.n; i += 1) {
    let sigma = 0;
    let cash = 0;
    let xb = 0;
    let xm = 0;
    let inside = true;
    let prev = 0;
    let step = 0;
    for (let t = 0; t < STEPS; t += 1) {
      const at = i * STEPS + t;
      const pr = sigmoid(xb);
      const pq = 100 * pr * (1 - pr);
      const bn = (pq * now[at]) / p.w;
      const bp = (pq * kept[at]) / p.w;
      let b = 0;
      if (!p.fade) b = Math.min(B_STAR, cap(sigma, cash, xb, xb));
      else if (p.gradual) {
        // Down a step while the depth now is under the step's share of (1 − h)·b*; up to the highest step whose share of
        // (1 + h)·b* the rested depth reaches. Re-entry at the book's price (a re-anchor), as `recommended`.
        let next = step;
        while (next > 0 && 4 * bn < (1 - p.h) * B_STAR * next) next -= 1;
        while (next < 4 && 4 * bp >= (1 + p.h) * B_STAR * (next + 1)) next += 1;
        if (next < step) {
          m.steps += step - next;
          if (step === 4) m.flaps += 1;
        }
        step = next;
        inside = step < 4;
        b = Math.min(((4 - step) / 4) * B_STAR, cap(sigma, cash, xb, xb));
      } else {
        let enter = false;
        if (inside && bp >= (1 + p.h) * B_STAR) {
          inside = false;
          xm = xb;
        } else if (!inside && bn < (1 - p.h) * B_STAR) {
          inside = true;
          enter = true;
          m.flaps += 1;
          m.steps += 1;
        }
        if (inside) {
          const target = Math.min(B_STAR, Math.max(FLOOR * B_STAR, B_STAR - bn, Math.min(prev, B_STAR - bp)));
          b = Math.min(target, cap(sigma, cash, xb, xb));
          if (enter && p.reentry !== 'anchor' && Math.abs(xb - xm) > 1e-9) {
            const old = Math.min(target, cap(sigma, cash, xb, xm));
            const cost = old * kl(pr, sigmoid(xm));
            const left = K - Math.max(sigma - cash, -cash, 0);
            if (p.reentry === 'old' || cost <= p.reentry * left) {
              b = old;
              sigma += b * (xb - xm);
              cash += b * (softplus(xb) - softplus(xm));
              m.stale += cost;
              m.staleTotal += cost;
              m.staleMax = Math.max(m.staleMax, cost);
              staleN += 1;
            }
          }
        }
      }
      prev = inside ? b : 0;
      // The 10-tick depth the market has now, whatever band the rule looks at.
      const total = b + (pq * ten[at]) / 10;
      if (total < 0.8 * B_STAR) m.shortfall += 1;
      m.makerDepth += b / B_STAR;
      if (!inside) m.outShare += 1;
      // The move of this step, at the depth chosen.
      const next = Math.max(-X_END, Math.min(X_END, world.x[at]));
      if (inside && b > 0) {
        sigma += b * (next - xb);
        cash += b * (softplus(next) - softplus(xb));
      }
      xb = next;
      // What is committed now: its worst loss if the book ran to either end at this depth.
      const exposure = Math.max(sigma - cash, -cash, 0);
      let worst = exposure;
      if (inside && b > 0) {
        const ay = sigma - cash;
        const an = -cash;
        const upSp = softplus(X_END) - softplus(xb);
        const dnSp = softplus(xb) - softplus(-X_END);
        worst = Math.max(
          worst,
          ay + b * (X_END - xb - upSp),
          an - b * upSp,
          ay - b * (xb + X_END - dnSp),
          an + b * dnSp,
        );
      }
      const posted = worst - exposure;
      m.posted += posted / K;
      m.committed += worst / K;
      m.decile[Math.floor((t * 10) / STEPS)] += posted / K;
      m.maxCommit = Math.max(m.maxCommit, worst / K);
    }
    const loss = -(cash - sigma * world.outcome[i]);
    m.spent += loss / K;
    m.worst = Math.max(m.worst, loss / K);
  }
  const steps = world.n * STEPS;
  m.flaps /= world.n;
  m.steps /= world.n;
  m.staleTotal /= world.n;
  m.stale = staleN > 0 ? m.stale / staleN : 0;
  m.outShare /= steps;
  m.posted /= steps;
  m.committed /= steps;
  m.makerDepth /= steps;
  m.shortfall /= steps;
  m.spent /= world.n;
  m.decile = m.decile.map((v) => v / (world.n * (STEPS / 10)));
  return m;
}

// -- the study ----------------------------------------------------------------------------------------------------

const BASE: Policy = { name: 'base', fade: true, w: 10, persist: 6, h: 0.25, reentry: 0.1 };
const policy = (name: string, over: Partial<Policy>): Policy => ({ ...BASE, name, ...over });

const POLICIES: Policy[] = [
  policy('lmsr', { fade: false }),
  policy('no hysteresis', { persist: 0, h: 0, reentry: 'old' }),
  policy('recommended', { persist: 12, reentry: 'anchor' }),
  policy('gradual', { persist: 12, reentry: 'anchor', gradual: true }),
  ...WIDTHS.map((w) => policy(`band ${w}`, { w })),
  ...[0, 0.1, 0.25, 0.5].map((h) => policy(`hysteresis ${h}`, { h })),
  ...PERSISTS.map((persist) => policy(`persist ${persist}h`, { persist })),
  policy('reentry old', { reentry: 'old' }),
  policy('reentry anchor', { reentry: 'anchor' }),
  ...[0.05, 0.1, 0.25].map((t) => policy(`reentry hybrid ${t}`, { reentry: t })),
];

const pad = (v: string | number, n: number) => String(v).padStart(n);
const pct = (v: number) => `${(v * 100).toFixed(1)}%`;

function main() {
  const n = Number(process.argv[2] ?? 500);
  const world = makeWorld(n, 1);
  const withDepth = POPULATIONS.filter((p) => p.rho > 0);
  const results = new Map<string, Map<string, Metrics>>();
  for (const pop of POPULATIONS) {
    const depth = makeDepth(pop, n, 100 + POPULATIONS.indexOf(pop));
    const byPolicy = new Map<string, Metrics>();
    for (const p of POLICIES) byPolicy.set(p.name, run(world, depth, p));
    results.set(pop.name, byPolicy);
  }
  const get = (pop: string, policyName: string) => results.get(pop)!.get(policyName)!;
  const mean = (policyName: string, pick: (m: Metrics) => number) =>
    withDepth.reduce((s, pop) => s + pick(get(pop.name, policyName)), 0) / withDepth.length;

  console.log(`book-fade-sim: ${n} paths x ${STEPS} hours, K = ${K}, b* = ${B_STAR.toFixed(2)}`);
  console.log('\ncheck, b*·KL(p ‖ 50%) at 60 70 80 90% (the spec: 2.9 11.9 27.8 53.1):');
  console.log('  ' + [0.6, 0.7, 0.8, 0.9].map((p) => (B_STAR * kl(p, 0.5)).toFixed(1)).join('  '));
  console.log(
    `check, exposure + posted never above K: ${[...results.values()]
      .flatMap((r) => [...r.values()])
      .reduce((a, m) => Math.max(a, m.maxCommit), 0)
      .toFixed(6)} of K; worst final loss ${[...results.values()]
      .flatMap((r) => [...r.values()])
      .reduce((a, m) => Math.max(a, m.worst), 0)
      .toFixed(6)} of K`,
  );

  const head =
    'policy'.padEnd(20) +
    [' flaps', ' steps', ' out', ' stale', ' staleΣ', ' posted', ' spent', ' depth', ' short'].join('');
  const row = (label: string, m: Metrics) =>
    label.padEnd(20) +
    [
      pad(m.flaps.toFixed(1), 6),
      pad(m.steps.toFixed(1), 6),
      pad(pct(m.outShare), 6),
      pad(m.stale.toFixed(1), 6),
      pad(m.staleTotal.toFixed(1), 8),
      pad(pct(m.posted), 7),
      pad(pct(m.spent), 7),
      pad(pct(m.makerDepth), 7),
      pad(pct(m.shortfall), 7),
    ].join('');
  console.log(
    '\ncolumns: flaps = re-entries a path in 30 days (gradual: from all pulled); steps = steps back in a path;\n' +
      'out = time out (all pulled); stale = expected cost of one stale re-entry (credits);\n' +
      'staleΣ = stale cost a path (credits); posted = mean posted reserve of K; spent = loss of K (the LMSR alone pays up to 100%);\n' +
      'depth = the maker’s mean depth of b*; short = time the depth for a 10-tick move was under 80% of b*.',
  );

  for (const pop of withDepth) {
    console.log(`\n== ${pop.name} (real depth ${pop.rho} b* at 10 ticks, ${pop.shape}) ==`);
    console.log(head);
    for (const name of ['lmsr', 'no hysteresis', 'recommended', 'gradual']) console.log(row(name, get(pop.name, name)));
  }

  console.log('\n== one choice at a time, the mean of the populations with real depth ==');
  const rows: [string, string[]][] = [
    ['band (ticks)', WIDTHS.map((w) => `band ${w}`)],
    ['hysteresis h', [0, 0.1, 0.25, 0.5].map((h) => `hysteresis ${h}`)],
    ['persistence', PERSISTS.map((p) => `persist ${p}h`)],
    ['rule', ['recommended', 'gradual']],
    ['re-entry', ['reentry old', 'reentry anchor', 'reentry hybrid 0.05', 'reentry hybrid 0.1', 'reentry hybrid 0.25']],
  ];
  for (const [title, names] of rows) {
    console.log(`\n${title}`);
    console.log(head);
    for (const name of ['lmsr', ...names]) {
      console.log(
        row(name, {
          flaps: mean(name, (m) => m.flaps),
          steps: mean(name, (m) => m.steps),
          outShare: mean(name, (m) => m.outShare),
          stale: mean(name, (m) => m.stale),
          staleTotal: mean(name, (m) => m.staleTotal),
          staleMax: Math.max(...withDepth.map((pop) => get(pop.name, name).staleMax)),
          posted: mean(name, (m) => m.posted),
          committed: 0,
          decile: [],
          spent: mean(name, (m) => m.spent),
          worst: 0,
          makerDepth: mean(name, (m) => m.makerDepth),
          shortfall: mean(name, (m) => m.shortfall),
          maxCommit: 0,
        }),
      );
    }
  }

  console.log('\n== the posted reserve over a market’s life (tenths of 30 days, of K), `hover` ==');
  for (const name of ['lmsr', 'no hysteresis', 'recommended', 'gradual']) {
    console.log(
      name.padEnd(16) +
        get('hover', name)
          .decile.map((v) => pad(pct(v), 7))
          .join(''),
    );
  }
  console.log('\n== subsidy spent and returned at resolution, of K, by population ==');
  console.log(
    'population'.padEnd(10) +
      ['lmsr spent', 'in-or-out spent', 'gradual spent', 'gradual returned'].map((s) => pad(s, 17)).join(''),
  );
  for (const pop of withDepth) {
    const a = get(pop.name, 'lmsr');
    const b = get(pop.name, 'recommended');
    const g = get(pop.name, 'gradual');
    console.log(
      pop.name.padEnd(10) +
        [pct(a.spent), pct(b.spent), pct(g.spent), pct(1 - g.spent)].map((s) => pad(s, 17)).join(''),
    );
  }
}

main();
