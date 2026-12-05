import { z } from 'zod';
import { MAX_BATCH } from '../book-migration';
import { Id, Micro, Price, Timestamp } from './schemas';

/** The schemas of `GET`/`POST /admin/markets/migrate-to-book` (#219), apart from `schemas.ts` as the institutions' are. */

export const BookMigrationQuery = z.object({
  marketId: Id.optional().meta({
    description: 'Only this market, in any state (for one market’s dialog). Without it: every open LMSR market.',
  }),
});

const Plan = z
  .object({
    price: Price.meta({ description: 'The YES price, the same before and after: the book shows the LMSR’s curve.' }),
    snappedFrom: Price.nullable().meta({
      description:
        'The YES price of the book’s level boundary that moves to the market’s price, before it moves; `null` when the price already is a boundary.',
    }),
    snap: z.number().min(0).meta({
      description:
        'How far that boundary moves, in probability (0.0005 is 0.05 points, at most half a level). Positions and balances do not move.',
    }),
    bid: Price.nullable().meta({ description: 'What the book bids for YES after the move; `null` at its end.' }),
    ask: Price.nullable().meta({ description: 'What the book asks for YES after the move; `null` at its end.' }),
  })
  .meta({ id: 'BookMigrationPlan', description: 'What moving the market to the book does.' });

export const BookMigrationCandidates = z
  .object({
    items: z.array(
      z.object({
        marketId: Id,
        slug: z.string(),
        problemSlug: z.string(),
        problemTitle: z.string(),
        dueAt: Timestamp,
        maker: z.string(),
        b: z.number().meta({ description: 'The market’s size parameter, in micro-units. It does not change.' }),
        collateralMicro: Micro,
        sharesMicro: z.array(Micro).meta({ description: 'The YES and NO shares people hold.' }),
        eligible: z.boolean(),
        code: z.string().nullable().meta({
          description:
            'Why it cannot move now: `already_book`, `market_already_resolved`, `market_not_open`, `market_closed` (past its due date), or `invalid_market` (its price is past the book’s ends).',
        }),
        reason: z.string().nullable(),
        plan: Plan.nullable(),
      }),
    ),
  })
  .meta({ id: 'BookMigrationCandidates' });

export const BookMigrationRequest = z
  .object({
    marketIds: z
      .array(Id)
      .min(1)
      .max(MAX_BATCH)
      .meta({ description: `The markets to move, at most ${MAX_BATCH}. Each moves in its own transaction.` }),
  })
  .meta({ id: 'BookMigrationRequest' });

export const BookMigrationResults = z
  .object({
    results: z.array(
      z.object({
        marketId: Id,
        status: z.enum(['migrated', 'skipped', 'failed']).meta({
          description:
            '`migrated`: it is a book now. `skipped`: it could not move (`code`, `message`); `already_book` when it is one, so a request can be sent again. `failed`: an error.',
        }),
        code: z.string().nullable(),
        message: z.string().nullable(),
        plan: Plan.nullable(),
      }),
    ),
  })
  .meta({ id: 'BookMigrationResults' });
