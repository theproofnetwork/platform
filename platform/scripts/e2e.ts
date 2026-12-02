/**
 * Drives a local end-to-end run with a fake verifier, beside `wrangler dev` and an executor:
 *
 *   setup [token file]   a market on it, three submissions, and a node (none without a file)
 *   setup-with <spec>    a market with another verifier (`Spec`), and its submissions
 *   outbox               what the web Worker's cron does
 *   check                the outcome; exits 1 when it isn't what it should be
 */
import 'dotenv/config';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { asc, eq } from 'drizzle-orm';
import { getDb, getPool } from '@/db';
import { challenges, markets, submissions, verificationEvidence, verifiers } from '@/db/schema';
import { Manifest } from '@/lib/contract';
import { LEAN } from './stand-in';
import { createAccount } from '@/server/accounts';
import { ApiError } from '@/server/api/errors';
import { requireChecked } from '@/server/compute/challenge';
import { processOutbox } from '@/server/compute/outbox';
import { createMarket } from '@/server/engine';
import { setSnapshotter } from '@/server/snapshots';
import { copySubmission, createSubmission } from '@/server/submissions';
import { MemoryAlarms } from '@/server/verification/alarms';
import { registerNode } from '@/verify-worker/app';

const IMAGE = 'docker.io/library/busybox@sha256:80e38f9a1b39188b8bdb28879178edb322a4402b081a9aedda1924609decd6f6';
const limits = { pids: 64 };
const SMALL = { cpus: 1, memoryMb: 128, diskMb: 16 };
const sh = (script: string) => ['/bin/sh', '-c', script];

/** Passes a submission that says "good", rejects "bad", and fails to build "broken". Four groups, one of them a fan-out. */
const manifest = Manifest.parse({
  version: 1,
  name: 'fake',
  parameters: LEAN,
  groups: Object.fromEntries(['list', 'part', 'build', 'check'].map((g) => [g, { min: SMALL, default: SMALL }])),
  entrypoints: {
    verify: {
      inputs: ['challenge', 'submission'],
      steps: [
        {
          name: 'list',
          group: 'list',
          image: IMAGE,
          command: sh(`echo '[{"value":"a"},{"value":"b"},{"needs":[0,1],"value":"c"}]' > /out/items`),
          inputs: ['job.submission'],
          outputs: [{ name: 'items', maxBytes: 1000, json: true }],
          limits,
          untrusted: true,
        },
        {
          name: 'part',
          group: 'part',
          image: IMAGE,
          // Each part holds its item, after the parts it needs.
          command: sh('cat /in/need-*.out /in/item.json > /out/out 2>/dev/null; true'),
          outputs: [{ name: 'out', maxBytes: 1000 }],
          forEach: { list: 'list.items', max: 5 },
          limits,
          untrusted: true,
        },
        {
          name: 'build',
          group: 'build',
          image: IMAGE,
          command: sh(
            'cat /in/job.json; grep -q broken /in/job.submission && exit 1; [ $(cat /in/part-2.out | grep -o value | wc -l) = 3 ] || exit 2; cp /in/job.submission /out/export',
          ),
          inputs: ['job.submission', 'part.out'],
          outputs: [{ name: 'export', maxBytes: 1000 }],
          limits,
          rejectOnFailure: 'build_failed',
          untrusted: true,
        },
        {
          name: 'judge',
          group: 'check',
          image: IMAGE,
          command: sh(
            'if grep -q good /in/build.export; then s=accept; else s=reject; fi; echo judged; echo "{\\"status\\":\\"$s\\",\\"reason\\":\\"fake_$s\\"}" > /out/verdict.json',
          ),
          inputs: ['job.challenge', 'build.export'],
          limits,
          check: true,
        },
      ],
    },
  },
});

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

async function upload(data: Buffer): Promise<string> {
  const e = process.env;
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${e.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: e.R2_ACCESS_KEY_ID!, secretAccessKey: e.R2_SECRET_ACCESS_KEY! },
  });
  await client.send(new PutObjectCommand({ Bucket: e.R2_BUCKET, Key: `snapshots/${sha(data)}.bundle`, Body: data }));
  return sha(data);
}

/** A verifier, and what to judge with it. Bundles are files. */
interface Spec {
  manifest: unknown;
  challenge: { bundle: string; commit: string; module: string; theorem: string };
  submissions: { bundle: string; commit: string; module: string }[];
}

const text = (value: string, n: number) => ({ data: Buffer.from(value), commit: String(n).padStart(40, '0') });

async function setup(tokenFile?: string) {
  const run = Date.now().toString(36);
  await begin(
    manifest,
    { ...text('a challenge', 0), module: 'E2E', theorem: 'E2E.t' },
    ['broken', 'bad', `good ${run}`].map((t, i) => ({ ...text(t, i + 1), module: 'S' })),
  );
  if (tokenFile) await node(tokenFile);
}

async function setupWith(file: string, tokenFile?: string) {
  const spec = JSON.parse(readFileSync(file, 'utf8')) as Spec;
  const read = <T extends { bundle: string }>(s: T) => ({ ...s, data: readFileSync(s.bundle) });
  // First: the challenge may have to be checked.
  if (tokenFile) await node(tokenFile);
  await begin(Manifest.parse(spec.manifest), read(spec.challenge), spec.submissions.map(read));
}

interface Source {
  data: Buffer;
  commit: string;
  module: string;
}

async function begin(manifest: Manifest, challengeSource: Source & { theorem: string }, sources: Source[]) {
  const db = getDb();
  const run = Date.now().toString(36);
  const [creator, prover] = await Promise.all(
    ['creator', 'prover'].map((n) =>
      createAccount({ handle: `${n}-${run}`, displayName: n, grantMicro: 1_000_000_000n }, db),
    ),
  );
  const [verifier] = await db
    .insert(verifiers)
    .values({
      slug: `${manifest.name}-${run}`,
      name: manifest.name,
      repoUrl: 'https://github.com/example/verifier',
      commit: sha(`v${run}`).slice(0, 40),
      sha256: sha(run),
      folder: `verifiers/${manifest.name}`,
      image: IMAGE,
      manifest,
    })
    .returning();
  const [challenge] = await db
    .insert(challenges)
    .values({
      slug: `e2e-${run}`,
      title: 'End to end',
      repoUrl: `https://github.com/example/e2e-${run}`,
      commit: challengeSource.commit,
      sha256: sha(run),
      bundleSha256: await upload(challengeSource.data),
      verifierId: verifier.id,
      params: { module: challengeSource.module, theorem: challengeSource.theorem },
    })
    .returning();
  for (;;) {
    try {
      await requireChecked(challenge, verifier, creator.id, db);
      break;
    } catch (err) {
      // A lost connection is worth another try: a check can take minutes.
      if (err instanceof ApiError && err.code !== 'challenge_being_checked') throw err;
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
  const market = await createMarket(
    {
      challengeId: challenge.id,
      creatorId: creator.id,
      dueAt: new Date(Date.now() + 86_400_000),
    },
    db,
  );
  for (const source of sources) {
    const bundleSha256 = await upload(source.data);
    setSnapshotter({
      take: async (git) => ({
        snapshot: { ...git, sha256: sha(source.data), bundleSha256 },
        keptFile: null,
        lineCount: null,
        sources: null,
        submodule: null,
      }),
    });
    const { submission } = await createSubmission({
      marketId: market.marketId,
      accountId: prover.id,
      locator: {
        git: { repoUrl: 'https://github.com/example/s', commit: source.commit },
        params: { module: source.module },
      },
    });
    // Copied now, with this source's snapshotter: the minute's `finishSnapshots` would see the last one.
    await copySubmission(submission.id);
  }
}

async function node(tokenFile: string) {
  const capacity = { cpus: 2, memoryMb: 7000, diskMb: 20_000 };
  const token = await registerNode(getDb(), `local-${Date.now()}`, new Date(Date.now() + 3 * 3_600_000), capacity);
  writeFileSync(tokenFile, token, { mode: 0o600 });
}

async function check() {
  const db = getDb();
  const rows = await db
    .select({ s: submissions, e: verificationEvidence })
    .from(submissions)
    .innerJoin(verifiers, eq(verifiers.id, submissions.verifierId))
    .leftJoin(verificationEvidence, eq(verificationEvidence.submissionId, submissions.id))
    .where(eq(verifiers.name, 'fake'))
    .orderBy(asc(submissions.createdAt));
  const seen = new Map(rows.map((r) => [r.s.id, r]));
  const got = [...seen.values()].slice(-3).map((r) => `${r.s.status}/${r.s.reason}`);
  const evidence = [...seen.values()].slice(-3).map((r) => r.e?.runs[0]);
  const [market] = await db
    .select()
    .from(markets)
    .where(eq(markets.resolvedSubmissionId, [...seen.keys()].at(-1)!));
  console.log(JSON.stringify({ got, market: market?.status ?? 'open', evidence }, null, 1));
  const want = ['rejected/build_failed', 'rejected/fake_reject', 'passed/ok'];
  if (JSON.stringify(got) !== JSON.stringify(want) || market?.status !== 'resolved') process.exitCode = 1;
}

async function main() {
  const [command, arg, arg2] = process.argv.slice(2);
  if (command === 'setup') await setup(arg);
  else if (command === 'setup-with') await setupWith(arg, arg2);
  else if (command === 'outbox') console.log('handled', await processOutbox(getDb(), new MemoryAlarms()));
  else if (command === 'check') await check();
  else throw new Error('setup, setup-with, outbox or check');
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => getPool().end());
