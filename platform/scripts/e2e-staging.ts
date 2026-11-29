/**
 * Submissions end to end against a deployed site (staging by default), through its public API only.
 *
 *   E2E_TOKEN=px_live_… E2E_FIXTURE_REPO=owner/name npm run e2e:staging
 *
 * Each run:
 *   1. pushes a fresh Lean package to a new branch `e2e/<run>` of E2E_FIXTURE_REPO (core Lean, no Mathlib):
 *      a challenge commit, and a child commit with four submission modules;
 *   2. opens a market on that challenge (the verifier's `check_challenge` runs first);
 *   3. submits all four: a proof, a `sorry`, one that doesn't compile, one that proves another statement;
 *   4. waits for each verdict and checks it and its evidence;
 *   5. submits the proof again (the verdict must be reused, not run again);
 *   6. waits for the market to resolve YES.
 *
 * A fresh theorem every run means nothing is reused from an earlier run: every step really runs on the
 * site's machines (AWS for staging), which costs a few machine-minutes. Exits 1 when anything differs.
 *
 * Env:
 *   E2E_TOKEN          an API key (`read,trade`) of the account that opens the market and submits; it pays the
 *                      market's collateral and the runs out of its quota.
 *   E2E_FIXTURE_REPO   a public github.com repository `owner/name` that `git push` can write to.
 *   E2E_BASE_URL       default https://staging.qedmarket.com
 *   E2E_VERIFIER       a verifier's id or slug; default a ready Lean verifier, official first, then the newest.
 *   E2E_TIMEOUT_MIN    the most to wait for everything, default 60.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = (process.env.E2E_BASE_URL ?? 'https://staging.qedmarket.com').replace(/\/+$/, '');
const TOKEN = process.env.E2E_TOKEN ?? '';
const REPO = process.env.E2E_FIXTURE_REPO ?? '';
const TIMEOUT_MS = Number(process.env.E2E_TIMEOUT_MIN ?? 60) * 60_000;
const POLL_MS = 15_000;
const TOOLCHAIN = 'leanprover/lean4:v4.34.0-rc2';
const FINAL = new Set(['passed', 'rejected', 'couldnt_finish', 'stalled']);

const started = Date.now();
const failures: string[] = [];
const stamp = () => `[${((Date.now() - started) / 1000).toFixed(0).padStart(5)}s]`;
const log = (msg: string) => console.log(`${stamp()} ${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function check(ok: boolean, what: string) {
  log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures.push(what);
}

// -- API --------------------------------------------------------------------

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function api(method: string, path: string, body?: unknown): Promise<{ status: number; json: Json }> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${BASE}/api/v1${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: Json;
    try {
      json = JSON.parse(text);
    } catch {
      // Cloudflare's own error pages (1102, 52x) aren't JSON. Reads are retried; writes are not, as a
      // write may have been stored before the error (issue #48).
      if (method === 'GET' && attempt < 4) {
        log(`     ${method} ${path}: ${res.status}, not JSON; retrying`);
        await sleep(2000 * attempt);
        continue;
      }
      throw new Error(`${method} ${path}: ${res.status}, not JSON: ${text.slice(0, 200)}`);
    }
    if (res.status === 429 && attempt < 6) {
      await sleep(5000 * attempt);
      continue;
    }
    return { status: res.status, json };
  }
}

async function ok(method: string, path: string, body?: unknown, want: number[] = [200]): Promise<Json> {
  const { status, json } = await api(method, path, body);
  if (!want.includes(status)) throw new Error(`${method} ${path}: ${status} ${JSON.stringify(json).slice(0, 500)}`);
  return json;
}

function overdue(what: string) {
  if (Date.now() - started > TIMEOUT_MS) throw new Error(`timed out waiting for ${what}`);
}

// -- fixtures ---------------------------------------------------------------

type Case = { name: string; module: string; source: (thm: string) => string; status: string; reason: string };

const STATEMENT = '2 + 2 = 4';
const CASES: Case[] = [
  {
    name: 'proof',
    module: 'Good',
    source: (t) => `theorem ${t} : ${STATEMENT} := by decide\n`,
    status: 'passed',
    reason: 'ok',
  },
  {
    name: 'sorry',
    module: 'Sorry',
    source: (t) => `theorem ${t} : ${STATEMENT} := by sorry\n`,
    status: 'rejected',
    reason: 'disallowed_axiom',
  },
  {
    name: "doesn't compile",
    module: 'Broken',
    source: (t) => `theorem ${t} : ${STATEMENT} := by omg\n`,
    status: 'rejected',
    reason: 'build_failed',
  },
  {
    name: 'other statement',
    module: 'Wrong',
    source: (t) => `theorem ${t} : 2 + 2 = 2 + 2 := rfl\n`,
    status: 'rejected',
    reason: 'statement_mismatch',
  },
];
const CHALLENGE_MODULE = 'E2EChallenge';

function lakePackage(libs: string[]): Record<string, string> {
  return {
    'lakefile.toml': `name = "e2e"\n${libs.map((l) => `\n[[lean_lib]]\nname = "${l}"\n`).join('')}`,
    'lake-manifest.json': `${JSON.stringify({ version: '1.2.0', packagesDir: '.lake/packages', packages: [], name: 'e2e', lakeDir: '.lake' })}\n`,
    'lean-toolchain': `${TOOLCHAIN}\n`,
  };
}

/** Pushes the challenge commit and the submissions commit on top of it; returns both commits. */
function pushFixtures(run: string, theorem: string): { challenge: string; submissions: string } {
  const dir = mkdtempSync(join(tmpdir(), 'px-e2e-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'px e2e',
        GIT_AUTHOR_EMAIL: 'e2e@invalid',
        GIT_COMMITTER_NAME: 'px e2e',
        GIT_COMMITTER_EMAIL: 'e2e@invalid',
      },
    }).trim();
  const write = (files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  };
  try {
    git('init', '-q', '-b', `e2e/${run}`);
    write({
      ...lakePackage([CHALLENGE_MODULE]),
      [`${CHALLENGE_MODULE}.lean`]: `-- End-to-end test ${run} of the submission pipeline.\ntheorem ${theorem} : ${STATEMENT} := by sorry\n`,
    });
    git('add', '-A');
    git('commit', '-q', '-m', `e2e ${run}: challenge`);
    const challenge = git('rev-parse', 'HEAD');

    git('rm', '-q', `${CHALLENGE_MODULE}.lean`);
    write({
      ...lakePackage(CASES.map((c) => c.module)),
      ...Object.fromEntries(CASES.map((c) => [`${c.module}.lean`, c.source(theorem)])),
    });
    git('add', '-A');
    git('commit', '-q', '-m', `e2e ${run}: submissions`);
    const submissions = git('rev-parse', 'HEAD');

    git('push', '-q', `https://github.com/${REPO}.git`, `e2e/${run}`);
    return { challenge, submissions };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// -- the run ----------------------------------------------------------------

async function main() {
  if (!TOKEN.startsWith('px_live_')) throw new Error('E2E_TOKEN must be an API key (px_live_…)');
  if (!/^[\w.-]+\/[\w.-]+$/.test(REPO)) throw new Error('E2E_FIXTURE_REPO must be owner/name on github.com');
  const repoUrl = `https://github.com/${REPO}`;

  const health = await (await fetch(`${BASE}/healthz`)).json();
  log(`site ${BASE} at commit ${health.commit}, database ${health.database}`);

  const me = await ok('GET', '/me');
  log(`signed in as ${me.handle}, balance ${me.balanceMicro ?? '?'} micro`);

  const verifiers = await ok('GET', '/verifiers');
  const wanted = process.env.E2E_VERIFIER;
  // By default a ready Lean verifier (one with `module` and `theorem` fields): an official one first, then the newest.
  const lean = (verifiers.items as Json[])
    .filter(
      (v) => v.state === 'ready' && v.parameters?.challenge?.fields?.theorem && v.parameters?.challenge?.fields?.module,
    )
    .sort((a, b) => Number(b.official) - Number(a.official) || String(b.createdAt).localeCompare(String(a.createdAt)));
  const verifier = wanted ? (verifiers.items as Json[]).find((v) => v.id === wanted || v.slug === wanted) : lean[0];
  if (!verifier) throw new Error(`no verifier ${wanted ?? '(ready, Lean)'} on the site`);
  log(`verifier ${verifier.slug} (${verifier.state}), versions ${JSON.stringify(verifier.versions)}`);
  const collateral = BigInt(verifiers.marketCollateralMicro);
  if (me.balanceMicro !== undefined && BigInt(me.balanceMicro) < collateral) {
    throw new Error(`balance ${me.balanceMicro} is below the market collateral ${collateral}`);
  }

  const run = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', 't').toLowerCase();
  const theorem = `e2e_${run}`;
  const commits = pushFixtures(run, theorem);
  log(
    `pushed ${repoUrl}/tree/e2e/${run}: challenge ${commits.challenge.slice(0, 12)}, submissions ${commits.submissions.slice(0, 12)}`,
  );

  // Market on a new challenge: the verifier checks the challenge first.
  const dueAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const created = await api('POST', '/markets', {
    newChallenge: {
      title: `E2E test ${run}`,
      description: `An automated end-to-end test of submissions (\`platform/scripts/e2e-staging.ts\`). The statement is \`${STATEMENT}\`.`,
      locator: { git: { repoUrl, commit: commits.challenge }, params: { module: CHALLENGE_MODULE, theorem } },
    },
    verifier: verifier.id,
    dueAt,
    slug: `e2e-${run}`,
  });
  let marketId: string;
  if (created.status === 201) {
    marketId = created.json.id;
    log(`market opened at once: ${created.json.url}`);
  } else if (created.status === 202) {
    log(`market pending while the challenge is checked: ${created.json.url}`);
    let pending = created.json;
    while (pending.status === 'checking') {
      overdue('the challenge check');
      await sleep(POLL_MS);
      pending = await ok('GET', `/pending-markets/${pending.id}`);
    }
    check(
      pending.status === 'opened',
      `challenge check passed (${pending.status} ${pending.reason ?? ''} ${pending.message ?? ''})`,
    );
    if (pending.status !== 'opened') return;
    marketId = pending.market.id;
    log(`market opened: ${pending.market.url}`);
  } else {
    throw new Error(`POST /markets: ${created.status} ${JSON.stringify(created.json).slice(0, 500)}`);
  }
  const market = await ok('GET', `/markets/${marketId}`);
  check(market.status === 'open', `market is open (${market.status})`);

  // Submit all four while the market is open: the proof resolves it.
  const subs: { c: Case; s: Json; seen: string[] }[] = [];
  for (const c of CASES) {
    const locator = { git: { repoUrl, commit: commits.submissions }, params: { module: c.module } };
    const s = await ok('POST', `/markets/${marketId}/submissions`, { locator }, [201]);
    check(['snapshotting', 'queued'].includes(s.status), `${c.name}: submitted, ${s.status} (${s.url})`);
    subs.push({ c, s, seen: [s.status] });
  }

  while (subs.some((x) => !FINAL.has(x.s.status))) {
    overdue('the verdicts');
    await sleep(POLL_MS);
    for (const x of subs.filter((y) => !FINAL.has(y.s.status))) {
      x.s = await ok('GET', `/submissions/${x.s.id}`);
      if (x.seen.at(-1) !== x.s.status) {
        x.seen.push(x.s.status);
        log(`     ${x.c.name}: ${x.s.status}${x.s.reason ? ` (${x.s.reason})` : ''}`);
      }
    }
  }

  for (const { c, s, seen } of subs) {
    check(
      s.status === c.status && s.reason === c.reason,
      `${c.name}: ${s.status}/${s.reason}, expected ${c.status}/${c.reason} (went ${seen.join(' → ')}${s.message ? `; "${String(s.message).slice(0, 200)}"` : ''})`,
    );
    check(s.snapshot !== null, `${c.name}: repository was snapshotted`);
    const { status, json: ev } = await api('GET', `/submissions/${s.id}/evidence`);
    check(
      status === 200 &&
        ev.verdict === c.status &&
        ev.reason === c.reason &&
        Array.isArray(ev.runs) &&
        ev.runs.length >= 1,
      `${c.name}: evidence ${status} says ${ev.verdict}/${ev.reason} with ${ev.runs?.length ?? 0} run(s)`,
    );
  }

  // The same proof again: a pass is reused, never run again.
  const good = subs[0];
  const again = await api('POST', `/markets/${marketId}/submissions`, {
    locator: { git: { repoUrl, commit: commits.submissions }, params: { module: good.c.module } },
  });
  if (good.s.status === 'passed') {
    check(
      again.status === 200 && again.json.id === good.s.id,
      `the proof again: ${again.status}, ${again.json.id === good.s.id ? 'the same submission' : `another (${again.json.id ?? again.json.error?.code})`}`,
    );
  } else {
    log(`     the proof again: ${again.status} (not checked, since the proof didn't pass)`);
  }

  if (good.s.status === 'passed') {
    let m = await ok('GET', `/markets/${marketId}`);
    while (m.status !== 'resolved') {
      overdue('the market to resolve');
      await sleep(POLL_MS);
      m = await ok('GET', `/markets/${marketId}`);
    }
    check(m.resolvedOutcome === 'yes', `market resolved ${m.resolvedOutcome}`);
  }
}

main()
  .catch((err) => {
    failures.push(String(err?.message ?? err));
    log(`FAIL ${err?.message ?? err}`);
  })
  .finally(() => {
    log(failures.length ? `${failures.length} failure(s):\n  - ${failures.join('\n  - ')}` : 'all checks passed');
    process.exit(failures.length ? 1 : 0);
  });
