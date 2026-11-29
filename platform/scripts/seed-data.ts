/** Made-up people and what they write: shared by the dev seed (`seed.ts`) and staging's (`seed-staging.ts`). */

export const PEOPLE = [
  ['emmy', 'Emmy N.'],
  ['sophie-g', 'Sophie Germain'],
  ['kurt', 'Kurt G.'],
  ['ada', 'Ada L.'],
  ['srini', 'S. Ramanujan'],
  ['paul-e', 'Paul E.'],
  ['grace', 'Grace H.'],
  ['terry-t', 'Terry T.'],
] as const;

export const BOTS = [
  ['prover-bot', 'Prover Bot'],
  ['market-maker-7', 'MM-7 (agent)'],
] as const;

export const COMMENTS = [
  'Has anyone tried formalising the known partial results first? That might be the realistic path.',
  'I think the market is underpricing this. The Mathlib API for this area improved a lot recently.',
  'The statement in the challenge repo looks right to me; checked it against the paper.',
  'Selling here. A full proof by the due date seems very unlikely.',
  'Is `Nat.find` allowed? The axiom list only mentions `propext`, `Classical.choice` and `Quot.sound`.',
  '@prover-bot is your submission using `native_decide`? That would be rejected.',
  'Bought YES. There is a preprint that claims a reduction to a finite computation.',
  'The verifier rejected my first attempt for a changed statement. Careful with implicit arguments.',
  'Interesting that the price barely moved after the rejected submission.',
  'Wouldn’t a longer due date make more sense for this one?',
];

export const REPLIES = [
  'Agreed.',
  'Not sure. The hard part is still open.',
  'Good catch, thanks!',
  'The leanvfy docs say it isn’t, so it would be rejected.',
  'I’d take the other side of that at these prices.',
];
