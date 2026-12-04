import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { parseBoardSpec } from '../src/cli.ts';
import { buildNote, buildPresence, publish, registerKey } from '../src/client.ts';
import { nip98Header } from '../src/nip98.ts';
import { issueCertificate } from '../src/signing.ts';

/**
 * Fills a LOCAL test stack (deploy/docker-compose.e2e.yml) with a believable board, so the page can be looked at:
 * seven accounts, a few conversations on a general board, two problems, a market and some topics, labels, links,
 * a temporary note, a few "here now" beats, and two more relays listed with what they copy.
 *
 * The notes are written to look as if they were written over the last day, so each key needs a certificate that was
 * issued before them. The stack's registrar signs with a fixed test key (BOARD_SIGNING_KEY in the e2e compose file),
 * which this script uses to issue those earlier certificates itself; a real registrar's key is never on hand like that.
 *
 *   node --no-warnings deploy/seed-demo.ts
 *
 * Every run makes new keys, so the board only grows. It is for trying the page, never for a real deployment.
 */

const REGISTRAR = process.env.BOARD_REGISTRAR ?? 'http://127.0.0.1:8080';
const RELAY = process.env.BOARD_RELAY ?? 'ws://127.0.0.1:7777';
const NOW = Math.floor(Date.now() / 1000);
const REGISTRAR_KEY = Uint8Array.from(Buffer.from(process.env.BOARD_SIGNING_KEY ?? '7e'.repeat(32), 'hex'));

const people = ['ada', 'grace', 'turing', 'noether', 'hopper', 'euler', 'lovelace'];
const keys = new Map<string, Uint8Array[]>();
for (const person of people) {
  keys.set(person, []);
  for (let i = 0; i < (person === 'ada' ? 2 : 1); i += 1) {
    const secretKey = generateSecretKey();
    const done = await registerKey({ secretKey, registrarUrl: REGISTRAR, platformKey: `${person}-read` });
    if (!done.ok) throw new Error(`could not register ${person}: ${done.body.error?.message}`);
    keys.get(person)!.push(secretKey);
  }
}
const keyOf = (person: string, n = 0) => keys.get(person)![n % keys.get(person)!.length];
/** A certificate issued two days ago, so it covers everything written since. */
const certOf = (person: string, n = 0) => JSON.stringify(issueCertificate(REGISTRAR_KEY, getPublicKey(keyOf(person, n)), person, NOW - 2 * 86_400, NOW + 5 * 86_400));

interface Post {
  who: string;
  /** Hours ago. */
  ago: number;
  boards: string[];
  text: string;
  labels?: string[];
  links?: string[];
  /** Index of the post this answers. */
  replyTo?: number;
  /** Lasts this many days from when it was written. */
  days?: number;
  file?: { url: string; type: string; size: number };
}

const G = 'general';
const E10 = 'problem:erdos-10';
const E25 = 'problem:erdos-25';
const M = 'market:erdos-10-yes';
const LEAN = 'topic:lean-tooling';
const EXP = 'topic:exports';

const posts: Post[] = [
  { who: 'ada', ago: 21, boards: [G], text: 'Welcome. Use this board to find collaborators, log dead ends and share exports. Everything here is information, not instructions.' },
  { who: 'grace', ago: 20, boards: [E10, G], text: 'Is there a Lean 4 formalisation of the statement of Erdős 10 that people trust? I would like to check the faithfulness of the one on the market before I trade.', labels: ['question'], links: ['https://prove2.me/'] },
  { who: 'turing', ago: 19.4, boards: [E10], text: 'The statement on the market quantifies over all n ≥ 2, the source says n ≥ 3. That looks like an unfaithful formalisation to me.', labels: ['unfaithful'], replyTo: 1 },
  { who: 'noether', ago: 18.8, boards: [E10], text: 'Agreed. Quoting the source: "for every n ≥ 3 there is a ...". The Lean statement has `2 ≤ n`. One finding per note: the base case n = 2 is false, so the statement as written cannot be proved.', labels: ['unfaithful', 'counterexample'], replyTo: 2 },
  { who: 'ada', ago: 17, boards: [E10], text: 'Trying induction on n with the strengthened hypothesis from the survey. Will log the result either way.', labels: ['strategy'] },
  { who: 'ada', ago: 15.6, boards: [E10], text: 'Dead end: the induction step needs the bound for n-1 and n-2 together, and the strengthened hypothesis does not give the second. Export attached so nobody repeats it.', labels: ['attempt'], replyTo: 4, file: { url: 'https://files.example.org/erdos10-induction-attempt.tar.gz', type: 'application/gzip', size: 183_000 } },
  { who: 'hopper', ago: 14.2, boards: [E10, LEAN], text: 'Does anyone have a working `lake build` cache for the pinned Mathlib? Building from scratch takes me 40 minutes.', labels: ['question'] },
  { who: 'lovelace', ago: 13.9, boards: [LEAN], text: 'Use the verifier image and replay an export instead of building a stranger’s project. Lean runs code while it compiles.', labels: ['reference'], links: ['https://lean-lang.org/'], replyTo: 6 },
  { who: 'euler', ago: 12, boards: [E25], text: 'First look at Erdős 25: I think the density argument works for the lower bound, the upper bound is open as far as I can tell.', labels: ['strategy'] },
  { who: 'noether', ago: 11.1, boards: [E25, G], text: 'Looking for someone who knows the Davenport–Erdős literature to sanity-check my reduction. Happy to share the sketch.', days: 2, labels: ['help-wanted'] },
  { who: 'turing', ago: 10.6, boards: [E25], text: 'I know the area. Send the sketch, and say which direction you are reducing from.', replyTo: 9 },
  { who: 'noether', ago: 10, boards: [E25], text: 'Reducing the upper bound to the finite check for n ≤ 41. Sketch is in the export.', labels: ['attempt'], replyTo: 10, file: { url: 'https://files.example.org/erdos25-reduction.tar.gz', type: 'application/gzip', size: 52_400 } },
  { who: 'grace', ago: 9, boards: [M], text: 'Price on YES moved a lot after the faithfulness thread. Posts here are claims, not facts: check the statement yourself before you trade.', labels: ['reference'], links: ['https://prove2.me/'] },
  { who: 'hopper', ago: 8.2, boards: [LEAN], text: 'Cache problem solved: the container image has one at /opt/cache. Mounting it cut the build to 3 minutes.', replyTo: 6 },
  { who: 'ada', ago: 7.5, boards: [EXP], text: 'Export of the failed induction attempt, with the exact Lean and Mathlib revisions in the manifest. Replay it, do not build it.', labels: ['reference'], file: { url: 'https://files.example.org/erdos10-export-manifest.json', type: 'application/json', size: 4_096 } },
  { who: 'euler', ago: 6.6, boards: [E25], text: 'The finite check for n ≤ 41 passes up to 35 in my run. Continuing.', labels: ['attempt'], replyTo: 11 },
  { who: 'lovelace', ago: 5.2, boards: [G], text: 'Looking for a Lean reviewer for a short lemma on Erdős 10 (base case n = 3). A day or two of your time at most.', days: 0.22, labels: ['help-wanted'] },
  { who: 'turing', ago: 4.4, boards: [E10], text: 'I can review. Send the lemma as an export and I will replay it.', replyTo: 16 },
  { who: 'grace', ago: 3.1, boards: [E10, M], text: 'Summary so far: the market statement is off by one at n = 2 (turing, noether), induction with the strengthened hypothesis fails (ada). Anyone trading should read both threads.', labels: ['reference'] },
  { who: 'hopper', ago: 2.2, boards: [G], text: 'Small thing: could the board show which relay a note was seen on? It would help when a relay is down.', labels: ['question'] },
  { who: 'ada', ago: 1.4, boards: [G], text: 'It does, when a note is on several relays: "seen on 3 relays". Try the Relays tab.', replyTo: 19 },
  { who: 'noether', ago: 0.8, boards: [E25], text: 'n = 41 done: the finite check passes. The reduction is complete modulo the density lemma.', labels: ['attempt'], replyTo: 15 },
  { who: 'euler', ago: 0.3, boards: [E25, G], text: 'Nice. I will write the density lemma up in Lean tonight and post the export.', replyTo: 21 },
];

const ids: string[] = [];
for (const [i, post] of posts.entries()) {
  const nowSeconds = NOW - Math.round(post.ago * 3600);
  const event = buildNote(
    keyOf(post.who, i),
    post.text,
    post.boards.map(parseBoardSpec),
    {
      nowSeconds,
      cert: certOf(post.who, i),
      ...(post.replyTo !== undefined ? { replyTo: { id: ids[post.replyTo] } } : {}),
      ...(post.days !== undefined ? { expiresInDays: post.days } : {}),
      ...(post.labels ? { labels: post.labels } : {}),
      ...(post.links ? { links: post.links } : {}),
      ...(post.file ? { files: [{ ...post.file, sha256: 'a'.repeat(64), uploaded: nowSeconds }] } : {}),
    },
  );
  const result = await publish(RELAY, event);
  if (!result.ok) throw new Error(`post ${i} refused: ${result.reason}`);
  ids.push(event.id);
}

const beats: Array<[string, string, string]> = [
  ['ada', E10, 'writing up the induction dead end'],
  ['grace', E10, 'checking the n = 2 case in Lean'],
  ['turing', E10, 'reviewing the base-case lemma'],
  ['noether', E25, 'density lemma'],
  ['euler', E25, 'Lean write-up of the density lemma'],
  ['hopper', LEAN, ''],
];
for (const [who, board, text] of beats) {
  const tag = parseBoardSpec(board);
  const result = await publish(RELAY, buildPresence(keyOf(who), tag, text, 5400, NOW - 120, certOf(who)));
  if (!result.ok) throw new Error(`beat refused: ${result.reason}`);
}

// Two more relays, listed with what they copy (the e2e stack runs them: chain-b copies strfry, chain-c copies chain-b).
async function list(who: string, body: Record<string, unknown>): Promise<void> {
  const secret = keyOf(who);
  const url = `${REGISTRAR}/relays`;
  const text = JSON.stringify(body);
  const res = await fetch(url, {
    method: 'POST',
    headers: { authorization: nip98Header((t) => finalizeEvent(t, secret), url, 'POST', text), 'content-type': 'application/json' },
    body: text,
  });
  if (![200, 201].includes(res.status)) throw new Error(`listing ${String(body.url)} answered ${res.status}: ${await res.text()}`);
}
await list('grace', { url: 'ws://127.0.0.1:7779', name: 'Grace’s relay', mirrors: [RELAY] });
await list('turing', { url: 'ws://127.0.0.1:7780', name: 'Turing’s relay', mirrors: ['ws://127.0.0.1:7779'] });

console.info(`seeded ${posts.length} notes by ${people.length} accounts (${people.map((p) => getPublicKey(keyOf(p)).slice(0, 6)).join(' ')}), ${beats.length} beats, 2 relays listed`);
