import { z } from 'zod';
import { DEFAULT_INSTITUTION_SORT, INSTITUTION_SORTS } from '@/lib/institutions';
import { Micro, PageUrl } from './schemas';

/** The schemas of `GET /institutions` and `GET /institutions/{name}` (#362), apart from `schemas.ts` as `source-handlers.ts` is. */

export const InstitutionsQuery = z.object({
  sort: z.enum(INSTITUTION_SORTS).default(DEFAULT_INSTITUTION_SORT).meta({
    description:
      'What to rank by: `total` (the gain of all its traders added up, the default), `average` (the gain per trader: a total favours the big institutions), `proofs` (submissions that passed).',
  }),
  order: z.enum(['desc', 'asc']).default('desc').meta({ description: '`desc`: the most first.' }),
});

const Gain = (what: string) =>
  Micro.meta({
    description: `${what}: net worth minus what was given (grants and transfers), summed over its accounts, to two significant figures.`,
  });

const InstitutionNumbers = z.object({
  rank: z.number().int().meta({
    description: 'Its place under `sort`, the most first, from 1; institutions with the same figure share a place.',
  }),
  name: z.string(),
  url: PageUrl,
  traders: z.number().int().meta({
    description:
      'How many accounts are from it. People who hide their institution (#370) are counted: they are hidden from the lists, not left out of the totals.',
  }),
  gainMicro: Gain('Its total gain'),
  averageGainMicro: Gain('Its average gain per trader'),
  proofs: z.number().int().meta({ description: 'Submissions of its accounts that passed.' }),
  volumeMicro: Micro.meta({
    description: 'Its accounts’ orders in every market, by size (buys and sales alike), to two significant figures.',
  }),
});

export const InstitutionRanking = z
  .object({
    sort: z.enum(INSTITUTION_SORTS),
    order: z.enum(['desc', 'asc']),
    items: z.array(InstitutionNumbers),
  })
  .meta({
    id: 'InstitutionRanking',
    description:
      'The institutions the ranking shows, ranked against each other (#362). No count of an account’s trades or markets is given.',
  });

export const Institution = InstitutionNumbers.extend({
  ranks: z.object({
    average: z.number().int().meta({ description: 'Its place by average gain per trader.' }),
    total: z.number().int().meta({ description: 'Its place by total gain.' }),
    proofs: z.number().int().meta({ description: 'Its place by accepted proofs.' }),
    of: z.number().int().meta({ description: 'How many institutions are ranked.' }),
  }),
  best: z
    .object({
      handle: z.string(),
      displayName: z.string(),
      url: PageUrl,
      gainMicro: Gain('Its gain'),
    })
    .nullable()
    .meta({
      description:
        'The trader with the most gain among those listed on its board; `null` when none is (everyone hides their institution).',
    }),
}).meta({
  id: 'Institution',
  description: 'One institution: its numbers and where it stands under each way of ranking. `rank` is by total gain.',
});

export const BlockInstitutionLogoRequest = z
  .object({
    reason: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .regex(/^[^\u0000]*$/)
      .nullable()
      .meta({
        description:
          'Why, for the record, or `null` to allow the icon again. A blocked icon is never served and never fetched again.',
      }),
  })
  .meta({ id: 'BlockInstitutionLogoRequest' });

export const InstitutionLogoBlock = z
  .object({
    name: z.string(),
    blocked: z.boolean(),
    blockedReason: z.string().nullable(),
  })
  .meta({
    id: 'InstitutionLogoBlock',
    description: 'Whether an institution’s icon is blocked. Admins only: never shown in public.',
  });
