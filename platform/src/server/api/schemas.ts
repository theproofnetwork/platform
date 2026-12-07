import { SEARCH_MODES } from '@/lib/search-ranking';
import { z } from 'zod';
import {
  ChallengePresentationView,
  Manifest,
  Sha256 as Sha256Hex,
  SubmissionMethodId,
  SubmissionMethodView,
} from '@/lib/contract';
import { AnyValues, Parameters } from '@/lib/contract/parameters';
import {
  COMMENT_REMOVAL_REASON_MAX,
  COMMENT_SEARCH_MAX,
  COMMENT_SORTS,
  MAX_COMMENT_LENGTH,
} from '@/lib/comment-limits';
import { FOLD_BELOW } from '@/lib/comment-votes';
import { CHECK_MARK_PROBLEM, hasCheckMark, verifierNameProblem } from '@/lib/names';
import { MARKET_SORTS } from '@/lib/query';
import { RANKING_SORTS } from '@/lib/ranking';
import { STATS_PERIODS } from '@/lib/site-stats';
import { SEARCH_MAX_LENGTH } from '@/lib/search';
import { ExportLocator, UploadRequest } from '@/lib/exports';
import { CREATOR_FEE_SHARE_BPS, TRADE_FEE_BPS } from '@/lib/fee';
import { ACTIVITY_DAYS, DAILY_TRADING_BONUS_MICRO, DAILY_TRADING_BONUS_MIN_FILL_BPS } from '@/lib/trading-days';
import { FADE_RULE_LIMITS } from '@/lib/book-fade';
import { ChallengeLocator, Snapshot, SubmissionLocator, VERDICTS, VerifierLocator } from '@/lib/locators';
import { MARKET_KINDS } from '@/lib/market-kinds';
import { isBlankLink, LINK_KINDS, LINK_SITES, parseProfileLink, type LinkKind } from '@/lib/profile-links';
import { REACTIONS, REACTORS_SHOWN } from '@/lib/reactions';
import { STEP_STATUSES } from '@/lib/run-progress';
import { RunResult } from '@/lib/runner';
import { MAX_TAGS, TAG_MAX_LENGTH } from '@/lib/tags';
import { TOKEN_NAME_MAX } from '@/lib/token-name';
import { RECIPIENT_QUERY_MAX, TRANSFERS_ENABLED } from '@/lib/transfer-limits';
import { TRANSFER_NOTE_MAX } from '@/lib/transfer-note';
import { MAX_VERSIONS, VerifierVersions } from '@/lib/verifier-versions';
import { BAN_REASON_MAX } from '../bans';
import { TOKEN_SCOPES } from '../tokens';
import { API_ERROR_CODES } from './errors';

export const ExportUploadRequest = UploadRequest;

/**
 * The `/api/v1` contract, as Zod. **One schema per boundary**, used three ways:
 * to parse requests, to validate every response on its way out, and to
 * generate the OpenAPI document (`server/api/openapi.ts`). A field that is not
 * here does not exist in the API.
 *
 * Conventions, as in acceptodds:
 * - Amounts and share quantities are integer **micro-units** (`\$1` =
 *   1,000,000), named `…Micro`, serialised as decimal strings so no client
 *   parses them into a float. Requests accept a string or a JSON integer.
 * - Prices are probabilities in [0, 1], as JSON numbers.
 * - Timestamps are ISO 8601 strings in UTC.
 */

// ---------------------------------------------------------------------------
// primitives
// ---------------------------------------------------------------------------

const MICRO_DESCRIPTION = 'Integer micro-units of `$𝕚` (`1 $𝕚` = 1,000,000), as a decimal string.';

/** Output: a bigint, sent as a decimal string (`http.respond` converts it). */
export const Micro = z
  .string()
  .regex(/^-?\d+$/)
  .meta({ description: MICRO_DESCRIPTION, example: '1500000' });

const MAX_INT64 = 9_223_372_036_854_775_807n;

/** Input: a decimal string or a JSON integer, parsed to a `bigint`. */
export const MicroInput = z
  .union([z.string().regex(/^-?\d{1,19}$/), z.number().int().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER)])
  .transform((v, ctx) => {
    const n = BigInt(v);
    if (n > MAX_INT64 || n < -MAX_INT64) {
      ctx.addIssue({ code: 'custom', message: 'out of range' });
      return z.NEVER;
    }
    return n;
  })
  .meta({ description: `${MICRO_DESCRIPTION} A JSON integer is also accepted.`, example: '10000000' });

export const Id = z.uuid();
/** Output: a Date, sent as ISO 8601 (`http.respond` converts it). */
export const Timestamp = z.iso.datetime({ offset: true });
export const TimestampOrNull = Timestamp.nullable();
export const Price = z.number().min(0).max(1).meta({ description: 'Implied probability.' });
export const Cursor = z
  .string()
  .nullable()
  .meta({ description: 'Opaque. Pass as `cursor` for the next page; `null` on the last page.' });
export const Ref = z
  .string()
  .min(1)
  .max(200)
  .meta({ description: 'An id (UUID) or a slug; for a problem also its number (`123` or `P123`).' });
export const Handle = z.string().min(1).max(100).meta({ description: 'An account’s handle, as shown after @.' });
/** Whether an account is the platform's own (#78): one account, `qedmarket`, shown with the official tick. */
export const OfficialAccount = z.boolean().meta({
  description:
    '`true` for the platform’s own account, @qedmarket, and for the admins’ accounts (#244): shown with the official tick.',
});
/** An absolute link to an object's page on the site (issue #18). */
export const PageUrl = z.string().meta({ description: 'Its page on the site, absolute.' });
/** A problem's short id (issue #38). */
export const ProblemNumber = z.number().int().meta({
  description:
    'The problem’s short id, written `P<number>` (`P123`): counting up from 100. Its page is `/problems/<number>`.',
});

export const PageQuery = z.object({
  cursor: z.string().max(512).optional().meta({ description: 'From a previous page’s `nextCursor`.' }),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const OutcomeLabel = z.enum(['yes', 'no']);

export const ErrorResponse = z
  .object({
    error: z.object({
      code: z.enum(API_ERROR_CODES),
      message: z.string(),
      details: z.record(z.string(), z.unknown()).optional(),
    }),
  })
  .meta({ id: 'Error' });

// ---------------------------------------------------------------------------
// meta
// ---------------------------------------------------------------------------

export const Version = z
  .object({ version: z.string(), commit: z.string().nullable(), startedAt: Timestamp })
  .meta({ id: 'Version' });

// ---------------------------------------------------------------------------
// challenges and verifiers
// ---------------------------------------------------------------------------

const Slug = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,59}$/)
  .meta({ description: 'Lower case `a-z0-9-`. Defaults to one made from the title.' });

/** Where the browsable copy of a repository is (#148). */
export const SourcesRef = z
  .object({
    sha256: Sha256Hex.meta({
      description: 'sha256 over the archive: its name in the store (`snapshots/<sha256>.files.tar`).',
    }),
    page: z.string().meta({ description: 'Its page on the site: the file list, each file as plain text.' }),
    url: z.string().meta({ description: 'The file list as JSON (`GET …/source`).' }),
  })
  .nullable()
  .meta({
    id: 'SourcesRef',
    description:
      'The browsable copy of the repository’s text files, taken with the snapshot. Null when none was kept: created before it, or by an older fetch node.',
  });

export const SourceFile = z
  .object({
    path: z.string().meta({
      description:
        'Its path in the repository, as the repository has it: untrusted text. A name that isn’t UTF-8 or is over 1024 bytes has `?` for every byte past ASCII, and is cut.',
    }),
    mode: z.enum(['100644', '100755', '120000']),
    bytes: z.number().int().min(0),
    shown: z.boolean().meta({ description: 'Whether its content is in the copy.' }),
    why: z.enum(['link', 'name', 'large', 'binary', 'capped']).nullable().meta({
      description:
        'Why it isn’t: a symbolic link; a name that isn’t UTF-8 or is too long; larger than 1 MiB; binary (a NUL in its first 8000 bytes); or past the copy’s 20 MB. Null when shown.',
    }),
    url: z.string().nullable().meta({ description: 'Its bytes, as `text/plain` (`GET …/source/file?path=`).' }),
  })
  .meta({ id: 'SourceFile' });

export const SourceListing = z
  .object({
    of: z.enum(['challenge', 'submission']),
    id: Id,
    locator: z.object({ repoUrl: z.string(), commit: z.string() }).nullable().meta({
      description: 'The original repository and commit, on GitHub. It may have changed or been deleted since.',
    }),
    snapshot: Snapshot.nullable(),
    takenAt: Timestamp.meta({
      description: 'When the copy was taken: when the challenge was created or the proof submitted.',
    }),
    sourcesSha256: z.string().nullable().meta({
      description:
        'The browsable copy’s sha256; null when none was kept (created before it, or by an older fetch node).',
    }),
    stored: z.enum(['archive', 'module', 'none', 'unreadable']).meta({
      description:
        '`archive`: every text file, from the browsable copy. `module`: only the module file the challenge’s snapshot kept (from before browsable copies), cut at 512 KiB. `none`: nothing is stored. `unreadable`: the copy can’t be read right now.',
    }),
    files: z.array(SourceFile).meta({
      description: 'The files stored, in `git ls-tree` order: every file of the repository when `stored` is `archive`.',
    }),
    moduleCut: z.boolean().meta({ description: 'The kept module file was cut at 512 KiB; its end isn’t stored.' }),
    unlisted: z.number().int().min(0).meta({ description: 'Files past the list’s limit, left out.' }),
    archiveUrl: z.string().nullable().meta({ description: 'The whole copy as a tar (`GET …/source/archive`).' }),
  })
  .meta({
    id: 'SourceListing',
    description:
      'qedmarket’s own browsable copy of a repository at its pinned commit (#148): the text files of at most 1 MiB, up to 20 MB in all, taken with the snapshot every run uses. Read-only; never fetched from GitHub.',
  });

export const SourceFileQuery = z.object({
  path: z.string().min(1).max(8192).meta({ description: 'The file’s `path`, as the listing gives it.' }),
});

const SnapshotOrNull = Snapshot.nullable().meta({
  description:
    'The copy of the repository the platform took when this was created, which every run uses: the commit, its tree digest and the bundle’s sha256. Null for one created before snapshots.',
});

export const Challenge = z
  .object({
    id: Id,
    slug: z.string(),
    title: z.string(),
    creatorBanned: z.boolean().meta({ description: 'Whoever made it is banned by an admin (issue #80).' }),
    description: z.string().nullable().optional().meta({
      description: 'Markdown with TeX math. Never decides anything. Left out of summaries (`view=summary`).',
    }),
    verifierId: Id,
    locator: ChallengeLocator,
    snapshot: SnapshotOrNull,
    sources: SourcesRef,
    sourceUrl: z.string().nullable().meta({
      description:
        'A link to the module in the original repository on GitHub, at the pinned commit. The original may have changed or been deleted since; verification uses the snapshot.',
    }),
    statement: z.string().nullable().optional().meta({
      description:
        'The displayed statement from the pinned snapshot or the verifier’s first passing challenge check; searched by `GET /markets?q=`. `null` when the file isn’t available or doesn’t declare the theorem. Only with one market or challenge (`GET /markets/{id}`), never in a list or a summary. For reading only: the verifier checks the real statement.',
    }),
    createdAt: Timestamp,
  })
  .meta({ id: 'Challenge' });

export const ChallengeList = z.object({ items: z.array(Challenge), nextCursor: Cursor }).meta({ id: 'ChallengeList' });

export const CreateChallengeRequest = z
  .object({
    title: z.string().trim().min(1).max(300),
    description: z.string().max(20_000).optional(),
    locator: ChallengeLocator.meta({
      description:
        'The values of the fields its verifier declares (`GET /verifiers/{id}`), and a repository at a full commit if it wants one. For Lean: the module and the theorem, stated with `sorry`. The platform snapshots the repository when the challenge is created: it must be public on github.com, without submodules, and at most 100 MB as a git bundle.',
    }),
    slug: Slug.optional(),
  })
  .meta({ id: 'CreateChallengeRequest' });

export const Verifier = z
  .object({
    id: Id,
    slug: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    locator: VerifierLocator,
    challengePresentation: ChallengePresentationView.optional(),
    official: z.boolean().meta({
      description: 'Checked and maintained by the platform (shown with a tick); otherwise third-party.',
    }),
    versions: z.record(z.string(), z.string()).meta({
      description:
        'What it checks with at its pinned commit, by tool, e.g. `{"lean": "v4.34.0-rc2"}`, as its registrant declared it. Never changes. Empty when none was declared.',
    }),
    deprecated: z
      .object({
        at: Timestamp,
        reason: z.string().nullable(),
        successorId: Id.nullable().meta({ description: 'The verifier to use instead (`GET /verifiers/{id}`).' }),
      })
      .nullable()
      .meta({
        description:
          'Added 2026-12-03 (issue #154). Deprecated by an admin, usually for a newer version: it takes no new challenges and no new markets (`verifier_deprecated`), but its markets go on as before, trading, taking submissions and resolving. `null` when not deprecated.',
      }),
    reusesArchivesOf: Id.nullable().meta({
      description:
        'The earlier verifier whose archives (dependencies it compiled) its jobs start from, read-only, when they have none of their own yet: what they add is kept apart. Chosen by an admin at registration; null for none.',
    }),
    createdAt: Timestamp,
  })
  .meta({ id: 'Verifier' });

export const VerifierDetail = Verifier.extend({
  state: z.enum(['ready', 'preparing', 'failed', 'blocked']).meta({
    description:
      'Only a `ready` verifier takes new markets, and only while it isn’t `deprecated`. `preparing`: its images are being copied.',
  }),
  stateReason: z.string().nullable(),
  parameters: Parameters.meta({ description: 'Challenge fields and legacy submission fields.' }),
  submissionMethods: z.record(SubmissionMethodId, SubmissionMethodView).meta({
    description: 'The submission methods offered by this verifier release, by method ID.',
  }),
}).meta({ id: 'VerifierDetail' });

export const VerifierPage = VerifierDetail.extend({
  creator: z
    .object({ handle: z.string(), official: OfficialAccount, url: PageUrl })
    .nullable()
    .meta({ description: 'Who registered it; null for one the platform registered.' }),
  marketCount: z.number().int().meta({ description: 'Markets on it, in any status.' }),
  volumeMicro: Micro.meta({ description: 'What its markets have traded in all.' }),
  otherVersions: z.array(VerifierDetail).meta({
    description:
      'The verifiers from the same folder of the same repository at other commits: its other versions, newest first (at most 20).',
  }),
}).meta({ id: 'VerifierPage' });

export const VerifierList = z
  .object({
    items: z.array(VerifierDetail),
    marketCollateralMicro: Micro.meta({
      description:
        'The default and minimum collateral for `POST /markets`. A gift covers this amount. A creator may choose more, up to `maxMarketCollateralMicro`, for a deeper market.',
    }),
    maxMarketCollateralMicro: Micro.meta({
      description:
        'The most a creator may put into one market as its collateral (`collateralMicro` of `POST /markets`).',
    }),
  })
  .meta({ id: 'VerifierList' });

export const OfficialVerifierRequest = z
  .object({
    official: z.boolean().meta({ description: '`true`: checked and maintained by the platform, shown with a tick.' }),
  })
  .strict()
  .meta({ id: 'OfficialVerifierRequest' });

export const BlockVerifierRequest = z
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
          'Why, or null to allow it again. A block pauses every open market of it (the reason is shown on them); allowing it again resumes the markets the block paused.',
      }),
  })
  .meta({ id: 'BlockVerifierRequest' });

export const DeprecateVerifierRequest = z
  .object({
    deprecated: z.boolean().meta({ description: '`true` deprecates it; `false` undoes a deprecation.' }),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .regex(/^[^\u0000]*$/)
      .nullable()
      .optional()
      .meta({ description: 'Why, shown with it. Only with `deprecated: true`.' }),
    successor: Ref.nullable().optional().meta({
      description:
        'The verifier to use instead, by id or slug: usually its newer version. Not itself, nor a deprecated one. Only with `deprecated: true`.',
    }),
  })
  .strict()
  .meta({ id: 'DeprecateVerifierRequest' });

export const ChallengeBlock = z
  .object({
    challengeId: Id,
    blockedReason: z.string().nullable(),
    changedMarkets: z.array(Id).meta({ description: 'The markets it paused (block) or resumed (unblock).' }),
  })
  .meta({ id: 'ChallengeBlock' });

export const CreateVerifierRequest = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(200)
      // The official tick is the platform's (issue #77): a name can't draw one of its own.
      .refine((n) => verifierNameProblem(n) === null, {
        error: (iss) => verifierNameProblem(String(iss.input)) ?? 'invalid name',
      }),
    description: z.string().max(20_000).optional(),
    locator: VerifierLocator,
    slug: Slug.optional().meta({
      description:
        'Lower case `a-z0-9-`. Defaults to one made from the name. Only admins may use `lean`, `official`, `admin` or one starting `lean-v<digit>`, `qed` or `proofexchange`.',
    }),
    manifest: Manifest.meta({ description: 'How a node runs it.' }),
    official: z.boolean().optional().meta({
      description: 'Checked and maintained by the platform: shown with a tick. Default false; only admins may set it.',
    }),
    versions: VerifierVersions.optional().meta({
      description: `What it checks with at the pinned commit, by tool, e.g. \`{"lean": "v4.34.0-rc2"}\`: at most ${MAX_VERSIONS}, names lower case \`a-z0-9-\`, versions only letters, digits and \`.-+_\` (at most 40). Shown on its card and page; it can't be changed later, so it must be what the commit uses.`,
    }),
    reusesArchivesOf: Id.optional().meta({
      description:
        "Admins only: the id of an earlier verifier whose archives its jobs start from, read-only, when they have none of their own yet (e.g. a new release of the same verifier, so it doesn't compile Mathlib again). Only for the same repository and toolchain, which the admin is responsible for; it can't be changed later.",
    }),
  })
  .meta({ id: 'CreateVerifierRequest' });

// ---------------------------------------------------------------------------
// markets
// ---------------------------------------------------------------------------

export const MarketStatus = z.enum(['open', 'closed', 'resolved', 'voided']).meta({
  description:
    '`open` for trading until the due date; `closed` after it, while the submissions made by then are verified; `resolved` YES or NO; `voided`: ended by an admin without an outcome, its traders refunded (`voided`). A paused market stays `open` or `closed`, with `pause` set.',
});

/** Why an admin paused, resumed or voided a market: shown on the market. */
const AdminReason = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .regex(/^[^\u0000]*$/);

export const MarketActionRequest = z
  .object({ reason: AdminReason.meta({ description: 'Why, in a sentence. Public: the market shows it.' }) })
  .meta({ id: 'MarketActionRequest' });

export const VoidRequest = MarketActionRequest.extend({
  maxShortfallMicro: MicroInput.optional().meta({
    description:
      'The most the treasury may pay, as `GET /markets/{id}/void/preview` showed it (`shortfallMicro`). Default 0: a void that needs the treasury is refused with `void_shortfall`, with the amount in `details`.',
  }),
}).meta({ id: 'VoidRequest' });

const VoidPlanFields = {
  refunds: z
    .array(z.object({ accountId: Id, handle: z.string(), refundMicro: Micro }))
    .meta({ description: 'Net trading refunds and the treasury’s collateral refund for a gift market.' }),
  clawbacks: z.array(z.object({ accountId: Id, handle: z.string(), owedMicro: Micro, collectedMicro: Micro })).meta({
    description:
      'Each account that took out more than it paid in: it pays that back, as far as its balance goes (`collectedMicro`).',
  }),
  creatorMicro: Micro.meta({
    description: 'What the creator gets back for its trades and any collateral it posted.',
  }),
  shortfallMicro: Micro.meta({
    description: 'What the clawbacks can’t collect, which the treasury pays so that every refund is whole.',
  }),
  makerMicro: Micro.meta({ description: 'What the market maker holds before the void.' }),
};

export const VoidPreview = z
  .object({
    ...VoidPlanFields,
    stake: z.boolean().meta({
      description: 'You traded in this market or opened it: another admin must void it (`admin_has_stake`).',
    }),
  })
  .meta({ id: 'VoidPreview', description: 'What a void would move now. Writes nothing.' });

export const MarketKind = z.enum(MARKET_KINDS).meta({
  description:
    'What the market asks. `solved_by`: is the challenge proved, as its verifier judges, by `dueAt`? The only kind so far.',
});

const Tags = z.array(z.string()).meta({
  description:
    'Labels to find the problem by, such as `millennium problem`: lower case, single spaces. Search them with `tag:` in `q`, or `tag`.',
});

export const ProblemRef = z
  .object({ id: Id, number: ProblemNumber, slug: z.string(), title: z.string(), url: PageUrl, tags: Tags })
  .meta({ id: 'ProblemRef', description: 'The problem a market is listed and discussed under.' });

/** The reference price of a market and what it is made of (issue #219, `lib/reference-price.ts`). */
const MarketReference = z
  .object({
    price: Price.meta({
      description:
        'The reference price, YES: the market maker’s price while no resting order is near it; with resting depth, the mid of the best bid and ask, weighted by how much of the depth near the price is resting orders (the rest being the maker’s), or the last trade when the spread is over 10 points. Never outside the maker’s own bid and ask.',
    }),
    bid: Price.nullable().meta({
      description:
        'The best YES bid, the maker’s and the resting orders’ together; `null` where nothing is bid (the end of the book).',
    }),
    ask: Price.nullable().meta({ description: 'The best YES ask, as `bid`; `null` where nothing is offered.' }),
    realDepth: z.number().min(0).meta({
      description:
        'The resting orders’ depth near the price, as the liquidity `b` (micro-shares) that moves the price as far per share. 0 with no resting order near it. No account is ever named.',
    }),
    makerDepth: z.number().min(0).meta({
      description: 'The market maker’s depth, as `b` (micro-shares): the market’s `b` while all its levels stand.',
    }),
  })
  .meta({ id: 'MarketReference' });

export const Market = z
  .object({
    id: Id,
    slug: z.string(),
    url: PageUrl,
    kind: MarketKind,
    problem: ProblemRef,
    label: z.string().meta({
      description:
        'The market’s shorthand among its problem’s markets, such as `by 31 Jan 2027`: a position in it reads `NO @ by 31 Jan 2027`.',
    }),
    question: z.string().meta({ description: 'The market as a question on its own.' }),
    status: MarketStatus,
    creatorBanned: z.boolean().meta({
      description:
        'Whoever opened it is banned by an admin (issue #80). It trades and resolves as any market; see also `challenge.creatorBanned`.',
    }),
    challenge: Challenge,
    verifier: Verifier,
    dueAt: Timestamp.meta({ description: 'YES if a submission made by this time passes the verifier.' }),
    maker: z.string().meta({
      description:
        'Added 2026-12-04 (issue #408). The market maker that prices its orders and holds its money, fixed when it opened: `lmsr`, or `book` (the LMSR in steps of 0.1%, issue #219: a flat price inside a step, an order that would go past 99% or below 1% refused with `invalid_size`). The default for new markets is an admin setting (`GET /admin/settings`), `lmsr` unless an admin sets it; a market keeps its own, unless an admin moves an open `lmsr` market to `book` (`POST /admin/markets/migrate-to-book`).',
    }),
    hasBook: z.boolean().meta({
      description:
        'Added 2026-12-04 (issue #219). Whether the market takes limit orders (`POST /markets/{id}/limit-orders`): its market maker is a book, with levels that resting orders are matched against. `false` for `lmsr`: limit orders are refused there with `limit_orders_unsupported`.',
    }),
    b: z.number().meta({
      description:
        'The market maker’s size parameter (for `lmsr`, the liquidity parameter), in micro-units. Fixed at creation.',
    }),
    collateralMicro: Micro.meta({
      description: 'The market maker’s maximum loss, `b · ln 2`, funded by the creator, the treasury, or both.',
    }),
    gifted: z.boolean().meta({ description: 'The treasury funded some or all of this market’s collateral.' }),
    sponsoredCollateralMicro: Micro.meta({ description: 'The portion of the collateral paid by the treasury.' }),
    creatorFeeShareBps: z.number().int().meta({
      description:
        'Added 2026-12-04 (issue #408). The share of the trade fees left after the creator’s loss is repaid that the creator gets when the market resolves, in basis points (100 = 1%): the `creator_fee_share_bps` setting as it was when the market opened. 0 for all markets opened before fees.',
    }),
    makerParams: z.string().optional().meta({
      description:
        'Added 2026-12-05 (issue #219). Only on a market with a book, when its stored levels are short: the recipe the book is built from (a JSON text), or the levels of a book that faded. A client builds the same book from it to size an order. Treat the text as opaque; absent when the levels are stored in full.',
    }),
    makerState: z
      .lazy(() => MakerState)
      .optional()
      .meta({
        description:
          'Added 2026-12-04 (issue #219). Only on a market with a book (`maker: book`): whether the maker offers all its levels, has taken some back where real orders give depth, or has re-anchored.',
      }),
    outcomes: z.array(z.object({ id: Id, label: OutcomeLabel, sharesMicro: Micro, price: Price })),
    reference: MarketReference.nullable().optional().meta({
      description:
        'Added 2026-12-04 (issue #219). The market’s reference price after its latest fill, with what it was made of: the price the pages show as its YES price. `null` or absent for a market that has not traded since it was added, and for one that ended. `outcomes[].price` keeps its meaning, the market maker’s own price; they are equal while no resting order is near it, which is every market today.',
    }),
    bestBid: Price.nullable().optional().meta({
      description:
        'Added 2026-12-05 (issue #219). Only on a market with a book that has traded and is open: the best YES bid, the maker’s and the resting orders’ together, as of its latest fill (the same as `reference.bid`); `null` where nothing is bid.',
    }),
    bestAsk: Price.nullable()
      .optional()
      .meta({ description: 'Added 2026-12-05 (issue #219). The best YES ask, as `bestBid`.' }),
    spread: z.number().min(0).nullable().optional().meta({
      description:
        'Added 2026-12-05 (issue #219). `bestAsk - bestBid`, in price (0.02 is two points); `null` when a side is empty.',
    }),
    mid: Price.nullable().optional().meta({
      description:
        'Added 2026-12-05 (issue #219). Halfway between `bestBid` and `bestAsk`; `null` when a side is empty.',
    }),
    volumeMicro: Micro,
    orderCount: z.number().int(),
    lastTradeAt: TimestampOrNull,
    resolvedOutcome: OutcomeLabel.nullable(),
    resolvedAt: TimestampOrNull,
    solution: z
      .object({ submissionId: Id, handle: z.string() })
      .nullable()
      .meta({ description: 'On YES: the passing submission and who submitted it.' }),
    resubmitUntil: TimestampOrNull.meta({
      description:
        'Past its due date: a submission made in time couldn’t finish, so the market doesn’t resolve NO before this time, and its submitter may submit it again until then. Null otherwise.',
    }),
    pause: z.object({ since: Timestamp, reason: z.string() }).nullable().optional().meta({
      description:
        'Added 2026-11-29. Paused by an admin, or because its verifier or challenge is blocked, and why: no quotes or orders (`market_paused`), submissions are taken but held until it is resumed, and it doesn’t resolve meanwhile. On resume, a pause that began before the due date moves the due date out by its length. `null` or absent when not paused.',
    }),
    voided: z.object({ at: Timestamp, reason: z.string() }).nullable().optional().meta({
      description:
        'Added 2026-11-29. Voided by an admin, and why (status `voided`): it ended without an outcome, and every order was reversed. `null` or absent otherwise.',
    }),
    createdAt: Timestamp,
  })
  .meta({ id: 'Market' });

export const VoidResult = z
  .object({ ...VoidPlanFields, market: Market })
  .meta({ id: 'VoidResult', description: 'The voided market, and what the void moved.' });

export const MarketList = z
  .object({
    items: z.array(Market),
    nextCursor: Cursor,
    semantic: z.boolean(),
    searchMode: z.enum(SEARCH_MODES),
    fallbackReason: z.string().optional(),
    candidateCount: z.number().int().optional().meta({
      description:
        'Size of the ranked result set, including keyword matches awaiting indexing. Not an exhaustive semantic total.',
    }),
    ignored: z.array(z.string()).meta({
      description: 'The parts of `q` that were left out (a filter with no value, terms past the limit), one line each.',
    }),
    asText: z.array(z.string()).meta({
      description:
        'Filters in `q` whose value couldn’t be read (`p=np`: `p` is `yes`, which takes a number), searched as text instead, as if quoted; one line each, with why.',
    }),
  })
  .meta({ id: 'MarketList' });

/** A query-string boolean: `true`/`1` or `false`/`0`. */
const QueryFlag = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1')
  .optional();

export const MarketListQuery = PageQuery.extend({
  search: z.enum(SEARCH_MODES).optional().meta({
    description:
      'Retrieval: keyword, bm25, embedding or hybrid; default keyword (operator configurable). Only for free-text relevance search; explicit phrases/boolean searches retain keyword semantics. AI failure falls back to BM25/keywords.',
  }),
  status: z
    .enum([...MarketStatus.options, 'all'])
    .optional()
    .meta({ description: 'Only markets with this status. Omitted or `all`: every status.' }),
  q: z.string().max(SEARCH_MAX_LENGTH).optional().meta({
    description:
      'A search, in the home page’s syntax. Words are full-text search of the challenge’s title, slug, declared fields, description and statement (the last word also matches as a prefix); `"a phrase"`, `-word`, `OR` and `( )` work. Filters: `param.<field>:` `title:` `theorem:` `module:` `repo:` `verifier:` `creator:` (contains; `!=` for does not), `status:open|closed|resolved`, `due<2027-06` (a UTC year, month or day), `yes>=70` (YES price in %), `volume>100` (in `$𝕚`), `trades>=5`; numbers and dates take `: = != > < >= <=`. `-` negates a filter or group. A filter whose value can’t be read is searched as text instead and listed in `asText`; one with no value is left out and listed in `ignored`.',
  }),
  sort: z.enum(MARKET_SORTS).optional().meta({
    description:
      'The order. `relevance`: how well the challenge matches the words of `q`, title first. `new`: newest first. `participants`: the most accounts that traded on the market’s problem or commented on it in the last 7 days, each account once. `ending`: closest to being decided, unresolved first and the earliest due date first. `active`: the latest trade on the market or comment on its problem first. With `grouped`, a problem ranks by its market with the latest activity. `trending`: only open markets whose positions accounts changed lately, the most such accounts first, then the biggest changes. Each account counts once, by its net change in the window (bought minus sold, a NO share counted as a short YES share), and only when that is at least one share, so trading back and forth counts for nothing. The window is the last 24 hours, or the last 7 days when fewer than 10 open markets moved in those 24 hours; a market nobody moved is left out. With `grouped`, a problem ranks by its market that moved most. `uncertain`: the YES price nearest 50% first. `likely` / `unlikely`: the highest / lowest YES price first. Those three put resolved markets last. `resolved`: the latest resolved first. `volume`: the most traded first, by size; with `grouped`, a problem by all its markets together (the home page’s default). With `grouped`, a problem ranks by its market that fits best. Default: `relevance` when `q` has words, else `new`.',
  }),
  creator: Handle.optional().meta({ description: 'Only markets this account created, by handle.' }),
  linksTo: Ref.optional().meta({
    description:
      'Only markets whose challenge’s description links to this problem (by id or slug, or by one of its markets’ id or slug): what builds on it.',
  }),
  linkedFrom: Ref.optional().meta({
    description:
      'Only markets on the problems that the descriptions of this problem’s challenges link to (the problem by id or slug, or by one of its markets’ id or slug): what it builds on.',
  }),
  following: QueryFlag.meta({
    description: 'Only markets you follow (`true`), or only ones you do not (`false`). Needs authentication.',
  }),
  held: QueryFlag.meta({
    description: 'Only markets you hold shares in (`true`), or only ones you do not (`false`). Needs authentication.',
  }),
  problem: Id.optional().meta({ description: 'Only markets on this problem.' }),
  tag: z
    .string()
    .max(TAG_MAX_LENGTH * 2)
    .optional()
    .meta({
      description:
        'Only markets on problems with this tag; case, dashes and spaces don’t matter. `GET /tags` lists them.',
      example: 'millennium problem',
    }),
  challenge: Id.optional().meta({ description: 'Only markets on this challenge.' }),
  verifier: Id.optional().meta({ description: 'Only markets with this verifier.' }),
  grouped: QueryFlag.meta({
    description:
      'One market per problem, the one with the next deadline: of the markets matching the other filters, open ones first, then the earliest due date. The rest are on `GET /problems/{id}`.',
  }),
  view: z.enum(['full', 'summary']).optional().meta({
    description:
      '`summary`: without the challenges’ descriptions, for lists that show only titles and prices. A list never carries Lean statements; `GET /markets/{id}` has them.',
  }),
});

export const MarketQuery = z.object({
  view: z.enum(['full', 'summary']).optional().meta({
    description:
      '`summary`: without the challenge’s description and statement, which never change: for polling prices.',
  }),
});

export const Problem = z
  .object({
    id: Id,
    number: ProblemNumber,
    slug: z.string(),
    url: PageUrl.meta({ description: 'Its page, absolute: `/problems/<number>`.' }),
    shareUrl: PageUrl.meta({ description: 'The short link to share it by, `/p/<slug>`, which opens its page.' }),
    title: z.string(),
    description: z.string().nullable().meta({ description: 'Markdown with TeX math. Decides nothing.' }),
    prize: z
      .object({
        problem: z.string(),
        amount: z.string(),
        approx: z.string().optional(),
        offeredBy: z.string(),
        url: z.string(),
        rules: z.string().optional(),
        relation: z.enum(['statement', 'implies', 'variant']),
      })
      .nullable(),
    tags: Tags,
    question: z.string().meta({
      description: 'What its markets ask, together: `<title> solved by …?` when they are all `solved_by`.',
    }),
    markets: z.array(Market).meta({
      description:
        'Every market on it, in any status, the soonest due first; their challenges without the Lean statement.',
    }),
    followerCount: z.number().int().meta({ description: 'Accounts following it.' }),
    traderCount: z.number().int().meta({ description: 'Accounts that have traded in any of its markets.' }),
    creator: z
      .object({ handle: z.string(), official: OfficialAccount, url: PageUrl })
      .nullable()
      .meta({ description: 'Who opened it; null for one the platform opened.' }),
    createdAt: Timestamp,
  })
  .meta({
    id: 'Problem',
    description:
      'A problem groups markets: each asks one question about it, such as whether it is solved by a date. Comments and follows belong to the problem, so they outlive every market on it.',
  });

export const SetTagsRequest = z
  .object({
    tags: z
      .array(z.string().max(TAG_MAX_LENGTH * 2))
      .max(MAX_TAGS * 2)
      .meta({
        description: `Every tag the problem should have, replacing the ones it has; at most ${MAX_TAGS}, each up to ${TAG_MAX_LENGTH} letters, digits and spaces. Case, dashes and repeats don’t matter.`,
        example: ['millennium problem', 'number theory'],
      }),
  })
  .strict()
  .meta({ id: 'SetTagsRequest' });

export const TagsState = z.object({ problemId: Id, tags: Tags }).meta({ id: 'TagsState' });

export const TagListQuery = z.object({
  open: QueryFlag.meta({ description: '`true`: count only problems with an open market.' }),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const TagList = z
  .object({
    items: z.array(
      z.object({
        tag: z.string(),
        problems: z.number().int().meta({ description: 'How many problems have it.' }),
      }),
    ),
  })
  .meta({ id: 'TagList', description: 'Tags in use, the most used first.' });

export const RankingQuery = z.object({
  agents: QueryFlag.meta({ description: '`false`: leave out AI agents’ accounts. Default: included.' }),
  sort: z.enum(RANKING_SORTS).default('netWorth').meta({
    description:
      'What to rank by: `netWorth` (the default: cash plus what its positions in open markets would sell for now, as the navbar counts it), `realised` (what it made in resolved markets: winning shares paid minus what its orders in them cost, #356), `winRate` (the share of resolved markets traded that made a profit), `volume` (its orders in every market, by size), `opened` (the markets it opened, #357), `proofs` (submissions that passed). There is no count of trades or markets.',
  }),
  order: z.enum(['desc', 'asc']).default('desc').meta({ description: '`desc`: the most first.' }),
  institution: z.string().trim().min(1).max(200).optional().meta({
    description:
      'Only this institution’s board: its accounts, ranked among themselves. Names as `GET /ranking/institutions` gives them.',
  }),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const Ranking = z
  .object({
    sort: z.enum(RANKING_SORTS),
    order: z.enum(['desc', 'asc']),
    institution: z
      .string()
      .nullable()
      .meta({ description: 'The institution whose board this is; `null` for everyone.' }),
    items: z.array(
      z.object({
        rank: z.number().int().meta({ description: 'Its place under `sort` and `order`, from 1.' }),
        handle: z.string(),
        displayName: z.string(),
        isBot: z.boolean().meta({ description: 'An AI agent’s account.' }),
        official: OfficialAccount,
        institution: z.string().nullable().meta({
          description:
            'The institution of the address it signed up with; `null` when the person hid it (#370, `institutionHidden`), and for an agent’s account.',
        }),
        institutionHidden: z.boolean().meta({
          description: 'Whether the account has an institution its person chose to hide (#370). Never which one.',
        }),
        url: PageUrl,
        profitMicro: Micro.meta({
          description:
            'What it earned: its net worth minus what it was given (grants and transfers), to two significant figures. Not an order of its own (#356): with everyone given the same, it restates net worth.',
        }),
        netWorthMicro: Micro.meta({
          description:
            'Its net worth: cash plus what its positions in open markets would sell for now, as the navbar counts it, to two significant figures (#268).',
        }),
        realisedMicro: Micro.nullable().meta({
          description:
            'What it made in resolved markets (#356): what its winning shares paid minus what its orders in them cost, sales counting as negative cost, to two significant figures. Negative is a loss; null without a resolved market traded in.',
        }),
        openedMarkets: z.number().int().meta({
          description: 'How many markets it opened, in any status (#357). Who opened a market is public on its page.',
        }),
        winRate: z.number().min(0).max(1).nullable().meta({
          description: 'The share of resolved markets traded that made a profit, in tens of percent; null without any.',
        }),
        volumeMicro: Micro.meta({
          description: 'Its orders in every market, by size (buys and sales alike), to two significant figures.',
        }),
        proofs: z.number().int().meta({ description: 'Its submissions that passed.' }),
      }),
    ),
  })
  .meta({
    id: 'Ranking',
    description:
      'Every account (people and agents; there is no opting out), ranked by `sort`, by default what it earned, unrealised gains included.',
  });

export const RankedInstitutions = z
  .object({
    items: z.array(
      z.object({
        name: z.string(),
        traders: z.number().int().meta({
          description: 'Its accounts on the ranking, including those who hide their institution (#370).',
        }),
      }),
    ),
  })
  .meta({
    id: 'RankedInstitutions',
    description:
      'The institutions with a board on the ranking: those an account shows (#370), with how many accounts are from it, the most first. `traders` counts every account from it, those who hide their institution too. One only hidden accounts are from has no board and isn’t listed.',
  });

export const SiteStatsQuery = z.object({
  period: z.enum(STATS_PERIODS).default('7d').meta({
    description:
      'What to count over: the last `24h`, `7d` or `30d` (rolling windows ending now), or `all` time. Default `7d`.',
  }),
});

const Count = z.number().int().min(0);

export const SiteStats = z
  .object({
    period: z.enum(STATS_PERIODS),
    since: TimestampOrNull.meta({ description: 'The start of the period; `null` for `all`.' }),
    generatedAt: Timestamp.meta({
      description: 'When these were counted. An answer is kept for a minute, so this may be up to a minute old.',
    }),
    accounts: z.object({
      total: Count.meta({
        description:
          'Every account, people and agents: not the house’s (nor a market’s maker), not the platform’s own, not an admin’s. An account is made when its address is confirmed.',
      }),
      people: Count,
      agents: Count.meta({ description: 'AI agents’ own accounts.' }),
      new: Count.meta({ description: 'Accounts made in the period.' }),
      newPeople: Count,
      newAgents: Count,
    }),
    institutions: z.object({
      shown: Count.meta({
        description:
          'The institutions shown on the site and the ranking (#343), as `GET /ranking/institutions` lists them.',
      }),
    }),
    trading: z.object({
      volumeMicro: Micro.meta({
        description:
          'What was traded in the period: every fill by the size of its cost, buys and sales alike, as a market’s volume counts it.',
      }),
      trades: Count.meta({ description: 'Fills in the period.' }),
      activeTraders: Count.meta({
        description: 'Accounts that made a fill in the period; not the platform’s own or an admin’s.',
      }),
      activeAgents: Count.meta({
        description: 'Of the active traders, the AI agents’ own accounts.',
      }),
      allTimeVolumeMicro: Micro,
      allTimeTrades: Count,
    }),
    markets: z.object({
      open: Count.meta({ description: 'Trading now: open and before their due date.' }),
      opened: Count.meta({ description: 'Opened in the period.' }),
      resolved: Count.meta({ description: 'Resolved in the period.' }),
      problemsSolved: Count.meta({
        description: 'Problems with a market that resolved in the period because a proof was accepted.',
      }),
    }),
    proofs: z.object({
      submitted: Count.meta({ description: 'Submitted in the period, whatever the verdict.' }),
      accepted: Count.meta({ description: 'Accepted (passed) in the period.' }),
      allTimeSubmitted: Count,
      allTimeAccepted: Count,
    }),
    comments: z.object({
      count: Count.meta({ description: 'Written in the period; those an admin removed are left out.' }),
    }),
    liveVisitors: Count.nullable().meta({
      description:
        'People on the site this moment, from the analytics (kept half a minute), whatever the period. `null` when the platform has no such number: it is not configured, or the analytics did not answer in time.',
    }),
  })
  .meta({
    id: 'SiteStats',
    description:
      'Numbers for the whole site in one period (#372): no name and no count belongs to a person. For `all`, “in the period” and “all time” are the same. The counts are kept for a minute.',
  });

export const HistoryQuery = z.object({
  points: z.coerce.number().int().min(2).max(500).default(100),
});

export const PriceHistory = z
  .object({
    items: z.array(z.object({ at: Timestamp, yes: Price })),
  })
  .meta({
    id: 'PriceHistory',
    description:
      'A market’s YES price over time, oldest first: the price it opened at, then the last fill in each of `points` equal slices of time from its first fill to now. Empty before any fill. Since 2026-12-04 (issue #219) a point after a fill is the market’s reference price at that fill when it has one, else the price the fill left; the two are equal while no resting order is near the price.',
  });

const ForecastSeries = z.object({
  markets: z.array(
    z.object({
      id: Id,
      slug: z.string(),
      dueAt: Timestamp,
      yes: Price.meta({
        description:
          'YES now: the market’s P(solved by `dueAt`). Since 2026-12-04 (issue #219) its reference price when it has one (`Market.reference`), else the market maker’s price; equal while no resting order is near the price.',
      }),
      yesDayAgo: Price.nullable().meta({ description: 'YES a day ago; null if it has never traded.' }),
      fitted: Price.meta({
        description: 'The non-decreasing fit to the YES prices (isotonic regression) at this due date.',
      }),
      weight: z.number().min(0).optional().meta({
        description:
          'Added 2026-12-04 (issue #219). What this market’s price counts for in the fit: the market maker’s depth plus the resting orders’ depth near the price, as `b` in micro-shares (only the ratios between markets count). A market’s `b` while no order rests near its price.',
      }),
    }),
  ),
  expectedAt: TimestampOrNull.meta({
    description:
      '𝔼: the expected solve date given a solve by the last due date, from the fit, linear between due dates from 0 now.',
  }),
  expectedDayAgoAt: TimestampOrNull.meta({ description: '𝔼 from the prices a day ago.' }),
  solvedByLast: Price.nullable().meta({ description: 'P(solved by the last due date) under the fit.' }),
  monotone: z.boolean().meta({ description: 'Whether the YES prices already rise with the due date.' }),
});

export const ProblemForecast = ForecastSeries.extend({
  now: Timestamp,
  series: z
    .array(
      ForecastSeries.extend({
        challenge: z.object({ id: Id, slug: z.string(), title: z.string() }),
        verifier: z.object({ id: Id, name: z.string(), slug: z.string() }),
      }),
    )
    .meta({ description: 'One fit per challenge and verifier release.' }),
}).meta({
  id: 'ProblemForecast',
  description:
    'Forecasts for open markets grouped by challenge and verifier release. The top-level dates and solved probability are null when several series exist. Each market’s fitted value comes from its own series.',
});

export const FollowState = z.object({ problemId: Id, following: z.boolean() }).meta({ id: 'FollowState' });

export const CreateMarketRequest = z
  .object({
    challenge: Ref.optional().meta({
      description: 'An existing challenge, by id or slug. Give this or `newChallenge`.',
    }),
    newChallenge: CreateChallengeRequest.optional().meta({
      description: 'A challenge, created with the market (or the existing one with the same locator).',
    }),
    verifier: Ref.optional().meta({
      description: 'Needed for a new challenge: a verifier, by id or slug. An existing challenge has its own.',
    }),
    problem: Ref.optional().meta({
      description:
        'The problem to list it under, by id or slug. By default the problem of the challenge’s other markets, or a new one with the challenge’s title and description.',
    }),
    dueAt: Timestamp.meta({ description: 'In the future.' }),
    slug: Slug.optional(),
    collateralMicro: MicroInput.optional().meta({
      description:
        'The market maker’s maximum loss in micro-units. For the LMSR, `b = collateral / ln 2`, so more collateral makes the market deeper. Defaults to `marketCollateralMicro` and cannot exceed `maxMarketCollateralMicro` (see `GET /verifiers`). Your balance must cover the amount left after any gift. When the market resolves, funders share what remains in proportion to what they paid.',
    }),
    requireGift: z.boolean().optional().meta({
      description:
        'Require a gift to cover the standard collateral. The creator pays any excess. If the gift is unavailable, the request fails with market_gift_unavailable and the creator pays nothing.',
    }),
  })
  .refine((v) => (v.challenge ? 1 : 0) + (v.newChallenge ? 1 : 0) === 1, {
    message: 'give exactly one of challenge, newChallenge',
  })
  .meta({ id: 'CreateMarketRequest' });

export const PendingMarket = z
  .object({
    id: Id,
    url: z.string().meta({ description: 'Its page, absolute.' }),
    status: z.enum(['checking', 'opened', 'failed', 'cancelled']).meta({
      description:
        '`checking`: the verifier checks the challenge, and the market opens by itself when it passes. `opened`: see `market`. `failed`: see `reason` and `message`; nothing was charged. `cancelled`: by its creator.',
    }),
    reason: z.string().nullable().meta({ description: 'Once failed: an API error code, such as `challenge_invalid`.' }),
    message: z.string().nullable(),
    creator: z.string().meta({ description: 'The creator’s handle.' }),
    challenge: z.object({ id: Id, slug: z.string(), title: z.string() }),
    verifier: z.object({ id: Id, slug: z.string(), name: z.string() }),
    problemId: Id.nullable().meta({ description: 'As asked; `null`: the challenge’s problem, or a new one.' }),
    dueAt: Timestamp,
    slug: z.string().nullable(),
    collateralMicro: Micro.meta({
      description:
        'The creator’s maximum charge while checking, less the standard collateral if a gift is required, or what they actually paid once opened.',
    }),
    market: z.object({ id: Id, slug: z.string(), url: z.string() }).nullable().meta({ description: 'Once opened.' }),
    createdAt: Timestamp,
    decidedAt: TimestampOrNull,
  })
  .meta({ id: 'PendingMarket' });

export const PendingMarketList = z.object({ items: z.array(PendingMarket) }).meta({ id: 'PendingMarketList' });

/**
 * A trade's size: the market maker prices it as a JS number, so it must be a
 * safe integer (|n| < 2^53, about 9 billion shares). Larger ones were a 500
 * (issue #48, LM-03).
 */
const TradeSize = MicroInput.refine(
  (n) => n <= BigInt(Number.MAX_SAFE_INTEGER) && n >= -BigInt(Number.MAX_SAFE_INTEGER),
  { message: 'at most 9007199254740991 micro-shares' },
);

export const TradeRequest = z
  .object({
    outcome: OutcomeLabel,
    sharesMicro: TradeSize.meta({ description: 'Signed: positive buys, negative sells. At most 2^53 − 1.' }),
  })
  .meta({ id: 'QuoteRequest' });

// A fill's prices are those of the outcome traded, not always YES's (issue #384): a NO buy takes the NO price up
// and the YES price down. The fields keep their values, which agents rely on; the web pages show YES.
const OutcomePriceBefore = Price.meta({
  description:
    'The price of `outcome` before the trade, as a probability. For `no` it is the NO price, 1 − the YES price: a NO buy takes it up and YES down.',
});
const OutcomePriceAfter = Price.meta({
  description:
    'The price of `outcome` after the trade, as a probability. For `no` it is the NO price, 1 − the YES price.',
});

export const Quote = z
  .object({
    marketId: Id,
    outcome: OutcomeLabel,
    sharesMicro: Micro,
    costMicro: Micro.meta({
      description: 'For the whole size, slippage included, without the fee. Positive is paid, negative is received.',
    }),
    feeMicro: Micro.meta({
      description:
        'Added 2026-12-04 (issue #408). The trade fee, never negative: paid on top of `costMicro` for a buy, taken out of what a sell receives. It is `f · min(a, 1 − a) · shares`, rounded up, with `f` the `trade_fee_bps` setting as a fraction (100 bps = 1%) and `a` the average price `costMicro / sharesMicro`, so a trade at a price near 0 or 1 pays little. `"0"` while the fee is 0 and on the shares an order only redeems. It does not move the price. A buy needs `costMicro + feeMicro`; a sell receives `−costMicro − feeMicro`. `maxCostMicro` limits `costMicro` alone.',
    }),
    priceBefore: OutcomePriceBefore,
    priceAfter: OutcomePriceAfter,
    redeemedPairsMicro: Micro.meta({
      description:
        'Added 2026-12-04. The YES and NO pairs this order closes, in micro-shares of each outcome: all the pairs you would hold once it is filled, so buying the side opposite to one you hold closes as many pairs as it buys, up to your holding. `"0"` when none, and in a quote asked for without credentials. A pair is closed in the order itself, so `positionAfterMicro` is already without it and a position is never shown as a YES and a NO together.',
    }),
    redeemPayoutMicro: Micro.meta({
      description:
        'Added 2026-12-04. What the closed pairs pay you, paid in the same order on top of `costMicro`: exactly 1 `$𝕚` a pair (1 micro-unit per micro-pair), with no fee and no effect on the price. The same cash as selling the shares you held would pay, to within a micro-unit.',
    }),
    maxSharesMicro: Micro.nullable().meta({
      description:
        'Added 2026-12-04 (issue #219). The largest order of this kind (the same outcome, buying or selling as `sharesMicro` does) that the market maker still takes from here, signed like `sharesMicro`, so that a larger one is refused with `invalid_size` and says this size in `details.maxSharesMicro`. `null` for a market maker that takes any size (`lmsr`); for a `book` market it is what is left up to 99% (buying) or down to 1% (selling).',
    }),
  })
  .meta({ id: 'Quote' });

/** Any text Postgres can store. */
export const IdempotencyKey = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\u0000]*$/);

export const OrderRequest = TradeRequest.extend({
  maxCostMicro: MicroInput.meta({
    description: 'Slippage limit, signed like `costMicro`: the order fails if it would cost more.',
  }),
  idempotencyKey: IdempotencyKey.optional().meta({
    description: 'Retrying with the same key returns the original fill. The header `Idempotency-Key` works too.',
  }),
}).meta({ id: 'OrderRequest' });

/** The rule of the daily trading bonus (#223), as the API's descriptions say it. */
export const DAILY_BONUS_RULE =
  'Once per UTC day, an account’s first fill whose cash is at least the minimum (`minFillMicro`) pays it the daily trading bonus: a market order, the crossing part of a limit order, or a resting order someone else fills. It is booked as a grant, not as trading profit, so the ranking does not count it as a gain. Admins set the bonus and the minimum; `GET /me` says what they are now. The streak counts consecutive UTC days with such a fill.';

export const DailyBonusPaid = z
  .object({
    paidMicro: Micro.meta({ description: 'The bonus paid to you, as a grant, on top of the fill.' }),
    streak: z
      .number()
      .int()
      .meta({ description: 'Your trading streak with today: the UTC days in a row with a qualifying fill.' }),
  })
  .meta({
    id: 'DailyBonusPaid',
    description: `Added 2026-12-07 (issue #223). This order earned today’s daily trading bonus. ${DAILY_BONUS_RULE}`,
  });

export const Fill = Quote.omit({ maxSharesMicro: true })
  .extend({
    orderId: Id,
    url: PageUrl.meta({ description: 'The trade’s page, absolute.' }),
    balanceAfterMicro: Micro.meta({
      description: 'Your balance after it, the daily trading bonus included when it paid one.',
    }),
    positionAfterMicro: Micro,
    createdAt: Timestamp,
    replayed: z.boolean(),
    dailyBonus: DailyBonusPaid.nullable().meta({
      description:
        'Added 2026-12-07 (issue #223). The daily trading bonus this order earned you, with your streak; `null` when it earned none: the day already had its qualifying fill, the cash was below the minimum, or the bonus is off. On a replay, the bonus the original order earned.',
    }),
  })
  .meta({ id: 'Fill' });

// ---------------------------------------------------------------------------
// limit orders and the book (issue #219)
// ---------------------------------------------------------------------------

const LimitLevel = z.number().int().min(1).max(99).meta({
  description:
    'Added 2026-12-04 (issue #219). A price in whole percent of the outcome traded, 1 to 99: a buy pays at most it, a sale takes at least it. A NO order at level `n` is the other side of a YES order at `100 − n`.',
});

export const LimitOrderRequest = z
  .object({
    outcome: OutcomeLabel,
    side: z.enum(['buy', 'sell']),
    sharesMicro: TradeSize.meta({
      description:
        'How many shares, positive for a sale too: any positive number, as for a market order (at most 2^53 − 1 micro-shares, what the market maker can price exactly). A sale needs the shares free: held, and not in another open sale.',
    }),
    limitLevel: LimitLevel,
    timeInForce: z.enum(['GTC', 'IOC', 'FOK']).default('GTC').meta({
      description:
        'Added 2026-12-05 (issue #219). `GTC` (the default): what does not cross rests until filled, cancelled or the market ends. `IOC`: fills what crosses now and cancels the rest without resting it (the order comes back `cancelled`, `remainingMicro` the part not filled). `FOK`: fills all of it now or nothing: refused with `fok_unfilled`, and nothing is written.',
    }),
    postOnly: z.boolean().default(false).meta({
      description:
        'Added 2026-12-05 (issue #219). Refuse an order that would trade now (`would_cross`), so it only ever rests. Cannot be combined with `IOC` or `FOK`.',
    }),
    idempotencyKey: IdempotencyKey.optional().meta({
      description: 'Retrying with the same key returns the original order. The header `Idempotency-Key` works too.',
    }),
  })
  .meta({ id: 'LimitOrderRequest' });

export const LimitOrder = z
  .object({
    id: Id,
    marketId: Id,
    outcome: OutcomeLabel,
    side: z.enum(['buy', 'sell']),
    limitLevel: LimitLevel,
    sharesMicro: Micro.meta({ description: 'What was asked for.' }),
    remainingMicro: Micro.meta({
      description: 'What is still to fill. Kept when the order is cancelled: what was never filled.',
    }),
    filledMicro: Micro.meta({ description: '`sharesMicro − remainingMicro`: filled at once or since.' }),
    escrowMicro: Micro.meta({
      description:
        'The cash held for an open buy, in the market maker’s account: `limitLevel` hundredths of a `$𝕚` for each share left, rounded up. `"0"` for a sale (its shares stay yours, not for sale elsewhere) and for an order that is no longer open.',
    }),
    status: z.enum(['open', 'filled', 'cancelled']),
    closedFor: z.enum(['user', 'resolved', 'voided']).nullable().meta({
      description:
        'Once `cancelled`: `user` (you cancelled it, or it was `IOC` and what did not cross was cancelled), `resolved` or `voided` (the market ended; the funds on hold came back). `null` otherwise.',
    }),
    createdAt: Timestamp,
    closedAt: TimestampOrNull,
  })
  .meta({
    id: 'LimitOrder',
    description:
      'Added 2026-12-04 (issue #219). A limit order on a market with a book (`hasBook`): what crosses the book is filled at once, at the price of what it meets; the rest rests at `limitLevel` until it is filled, cancelled, or the market ends.',
  });

export const LimitOrderResult = z
  .object({
    order: LimitOrder.meta({
      description: 'As it is after placing: `open` (all or part of it rests), `filled` (all of it crossed).',
    }),
    fill: Fill.nullable().meta({
      description:
        'The part that crossed the book at once, as the fill of a market order of that size (cost, fee, prices, redeemed pairs, balance and position after); `null` when nothing crossed. Resting orders are filled at their own price, so it can be better than the limit.',
    }),
    replayed: z.boolean().meta({ description: 'True when an idempotent retry returned the original order.' }),
  })
  .meta({ id: 'LimitOrderResult' });

export const MyLimitOrder = LimitOrder.extend({
  marketSlug: z.string(),
  marketLabel: z.string(),
  marketUrl: PageUrl,
}).meta({ id: 'MyLimitOrder' });

export const MyLimitOrderQuery = PageQuery.extend({
  status: z.enum(['open', 'closed', 'all']).default('open').meta({
    description: '`open`: resting now; `closed`: filled or cancelled; `all`. Newest first.',
  }),
  market: Ref.optional().meta({ description: 'Only this market’s orders: its id or slug.' }),
});

export const CancelLimitOrdersQuery = z.object({
  market: Ref.optional().meta({
    description: 'Only this market\u2019s orders: its id or slug. Without it, every market.',
  }),
});

export const CancelledLimitOrders = z
  .object({
    cancelled: z.array(Id).meta({
      description:
        'The ids of the orders that were open and are now cancelled, market by market, oldest first. Empty when none was open.',
    }),
  })
  .meta({ id: 'CancelledLimitOrders' });

export const MyLimitOrders = z
  .object({ items: z.array(MyLimitOrder), nextCursor: Cursor })
  .meta({ id: 'MyLimitOrders' });

export const BookLevel = z
  .object({
    level: z.number().int().min(1).max(99).meta({
      description:
        'The YES price in whole percent at which a limit order starts to meet these shares: a YES limit at this level (or a NO limit at `100 − level`) reaches them. The maker’s levels sit between two whole percents and are shown at the nearest one a counterparty’s limit can reach them from.',
    }),
    makerMicro: Micro.meta({ description: 'Shares the market maker offers here.' }),
    othersMicro: Micro.meta({
      description: 'Shares in other accounts’ resting orders here: a sum, never who they belong to.',
    }),
    ownMicro: Micro.meta({
      description: 'Shares in your own resting orders here; `"0"` when not signed in.',
    }),
  })
  .meta({ id: 'BookLevel' });

export const Book = z
  .object({
    marketId: Id,
    hasBook: z.boolean().meta({ description: 'Whether the market takes limit orders. `false`: both lists are empty.' }),
    asks: z.array(BookLevel).meta({
      description:
        'Shares offered to a buyer of YES, cheapest level first: sell-YES and buy-NO orders, and the maker’s levels above its position. All in shares of one outcome: a share is a share of YES or of NO alike.',
    }),
    bids: z.array(BookLevel).meta({
      description:
        'Shares wanted by a seller of YES, dearest level first: buy-YES and sell-NO orders, and the maker’s levels at or below its position.',
    }),
  })
  .meta({
    id: 'Book',
    description:
      'Added 2026-12-04 (issue #219). A market’s depth by level in YES terms, as a snapshot: the maker’s size and the others’ apart, your own marked, and no account named. Levels with nothing are left out.',
  });

export const Tape = z
  .object({
    items: z.array(
      z.object({
        id: Id,
        url: PageUrl,
        outcome: OutcomeLabel,
        agent: z.boolean().meta({
          description:
            'An AI agent’s trade: sent with an API key, or by an agent’s account. Every trade through the API is an agent’s.',
        }),
        sharesMicro: Micro,
        costMicro: Micro,
        priceBefore: OutcomePriceBefore,
        priceAfter: OutcomePriceAfter,
        referencePrice: Price.nullable().optional().meta({
          description:
            'Added 2026-12-04 (issue #219). The market’s reference price after this fill, as a YES probability whatever `outcome` is: what its charts draw. `null` for a fill from before it. See `Market.reference`.',
        }),
        createdAt: Timestamp,
      }),
    ),
    nextCursor: Cursor,
  })
  .meta({ id: 'Tape' });

export const Trade = z
  .object({
    id: Id,
    url: PageUrl,
    market: z.object({ id: Id, slug: z.string(), title: z.string(), url: PageUrl }),
    outcome: OutcomeLabel,
    agent: z.boolean().meta({
      description:
        'An AI agent’s trade: sent with an API key, or by an agent’s account. Every trade through the API is an agent’s.',
    }),
    sharesMicro: Micro.meta({ description: 'Signed: negative for a sell.' }),
    costMicro: Micro.meta({ description: 'Signed: negative for a sell, which paid out.' }),
    priceBefore: OutcomePriceBefore,
    priceAfter: OutcomePriceAfter,
    createdAt: Timestamp,
  })
  .meta({
    id: 'Trade',
    description: 'One fill. Anonymous, as the whole tape is: never who made it, only whether an agent did.',
  });

export const TapeQuery = z.object({
  after: z.string().max(512).optional().meta({ description: 'A previous page’s `nextCursor`.' }),
  limit: z.coerce.number().int().min(1).max(500).default(200),
  order: z.enum(['asc', 'desc']).default('asc').meta({ description: '`asc`: oldest first; `desc`: newest first.' }),
});

export const HoldersQuery = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const MarketHolders = z
  .object({
    status: MarketStatus,
    resolvedOutcome: OutcomeLabel.nullable().meta({ description: 'The outcome it resolved to; `null` before.' }),
    total: z
      .number()
      .int()
      .meta({ description: 'How many accounts there are in all: `items` holds the first `limit` of them.' }),
    items: z.array(
      z.object({
        handle: z.string(),
        displayName: z.string(),
        isBot: z.boolean().meta({ description: 'An AI agent’s account.' }),
        official: OfficialAccount,
        url: PageUrl,
        positions: z
          .array(z.object({ outcome: OutcomeLabel, sharesMicro: Micro.meta({ description: 'Exact shares held.' }) }))
          .meta({
            description:
              'What it holds on each side, yes before no: now, while the market trades or waits for a verdict, and what it held when it resolved after that. Empty for an account that had sold out before.',
          }),
        profitMicro: Micro.nullable().meta({
          description:
            'Once resolved: what its winning shares paid minus what its orders in this market cost, sales counting as negative cost, to two significant figures (as `realisedMicro` on the ranking). Negative for an account that moved the price away from the outcome. `null` before.',
        }),
      }),
    ),
  })
  .meta({
    id: 'MarketHolders',
    description:
      'The accounts that hold a market (#217): the same exact positions as `GET /accounts/{handle}/positions`, seen from the market; never the tape’s fills or their times. Open or closed: the most shares first. Resolved: every account that traded in it, the most profit first, so who moved the price toward the outcome the most. Voided: none.',
  });

// ---------------------------------------------------------------------------
// submissions and verification
// ---------------------------------------------------------------------------

export const SubmissionStatus = z
  .enum(['snapshotting', 'queued', 'verifying', 'passed', 'rejected', 'couldnt_finish', 'stalled'])
  .meta({
    description:
      '`snapshotting`: its repository is being copied; it counts as submitted already. `queued`: its run of the selected submission method waits for a machine or is running; one run decides it. `verifying`: no longer used. `passed` and `rejected` are final verdicts. `couldnt_finish`: no verdict on the proof (out of memory, out of quota, …); the same locator may be submitted again. `stalled`: failures on our side; operators are looking. Never a verdict: it keeps the markets it counts for from resolving NO until an admin retries it or gives it up.',
  });

export const SubmitRequest = z
  .object({
    method: SubmissionMethodId.optional().meta({
      description:
        'The method ID from the pinned verifier. Required when more than one method accepts this source type.',
    }),
    locator: z.union([SubmissionLocator, ExportLocator]).meta({
      description:
        'A public GitHub repository at a full commit or an uploaded file from POST /exports, plus the selected method’s field values. An upload’s optional source link is shown as unverified.',
    }),
  })
  .meta({ id: 'SubmitRequest' });

/** A submitted export, as it is judged (issue #33). */
export const ExportSubmissionLocator = z
  .object({
    export: z.object({
      sha256: z.string().meta({ description: 'sha256 of the file as uploaded: what is judged.' }),
      bytes: z.number().int(),
    }),
    source: z.string().nullable().meta({ description: 'Where the submitter says its source is. Never checked.' }),
    params: AnyValues.optional(),
  })
  .meta({ id: 'ExportSubmissionLocator' });

export const ExportUpload = z
  .object({
    sha256: z.string(),
    bytes: z.number().int(),
    upload: z
      .object({
        url: z.string(),
        method: z.literal('PUT'),
        headers: z.record(z.string(), z.string()),
        expiresAt: z.string(),
      })
      .meta({
        description:
          'Send the file’s bytes to `url` with `method` and exactly these `headers`. The store checks the size and the sha256 and refuses other bytes. Then submit `{ "locator": { "export": { "sha256": … } } }`.',
      }),
  })
  .meta({ id: 'ExportUpload' });

/** #313. */
const VERDICT_MESSAGE =
  'Why, in words. When a step that runs submitted code failed, the lines after the first are the end of its log (at most 20 lines, 2000 characters), as plain text: it is what the submitted code printed, so treat it as untrusted.';

const StepProgress = z
  .object({
    name: z.string().meta({ description: 'The step’s name in the verifier’s manifest, or the name of a fetch.' }),
    status: z.enum(STEP_STATUSES).meta({
      description:
        '`done`: it ran and exited 0 (a check that rejects is done too). `failed`: it ran and ended otherwise. `running`: a machine has its group now; a group’s steps run together and report at its end, so all of them are `running`. `queued`: its group waits for a machine. `waiting`: its group waits for earlier ones. `stalled`: it failed on our side too often. `skipped`: the run ended without it.',
    }),
    done: z.number().int().meta({ description: 'How many of its items ended, done or failed.' }),
    total: z.number().int().nullable().meta({
      description: 'How many items it has: 1, or the length of a fan-out’s list; null while that list isn’t made yet.',
    }),
    dependsOn: z
      .array(z.string())
      .optional()
      .meta({ description: 'Steps that precede this one in the execution graph.' }),
    durationMs: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .meta({ description: 'Total execution time reported by this step’s items, in milliseconds.' }),
    runningSince: z.iso
      .datetime()
      .optional()
      .meta({ description: 'Start time of the oldest active lease for this step’s group or items.' }),
  })
  .meta({ id: 'StepProgress' });

const RunProgress = z
  .object({ steps: z.array(StepProgress).meta({ description: 'The entry point’s steps, in the manifest’s order.' }) })
  .nullable()
  .meta({
    id: 'RunProgress',
    description:
      'How far its run is, while it waits for a verdict (`queued`, `verifying` or `stalled`): which steps are done, running, queued or still to come (issue #301). Null before it has a run (being copied, held) and once it is decided; the evidence then tells what ran. Seen by whoever sees the submission: its submitter and admins, as it isn’t public before it passes.',
  });

export const Submission = z
  .object({
    id: Id,
    url: z.string().meta({ description: 'Its page, absolute: the permalink to share it by.' }),
    challengeId: Id,
    verifierId: Id,
    method: SubmissionMethodId,
    methodLabel: z.string().optional(),
    submitter: z.string().meta({ description: 'The submitter’s handle.' }),
    locator: z.union([SubmissionLocator, ExportSubmissionLocator]),
    snapshot: SnapshotOrNull,
    sources: SourcesRef,
    sourceUrl: z.string().nullable(),
    status: SubmissionStatus,
    reason: z.string().nullable().meta({ description: 'A stable reason code from the verifier or the platform.' }),
    message: z.string().nullable().meta({ description: VERDICT_MESSAGE }),
    evidenceUrl: z.string().nullable().meta({
      description: 'The verdict’s permanent evidence (`GET /submissions/{id}/evidence`): the run’s logs and hashes.',
    }),
    createdAt: Timestamp.meta({ description: 'When it was submitted.' }),
    countsAt: Timestamp.meta({
      description:
        'What counts against a market’s due date: `createdAt`, except for the same locator submitted again by its submitter within 2 days of a `couldnt_finish`, also past the due date, which keeps the earlier one’s.',
    }),
    decidedAt: TimestampOrNull,
    held: z.boolean().optional().meta({
      description:
        'Stored but not yet run, because every open market it counts for is paused. It runs once one is resumed. Ends as `couldnt_finish` (`market_voided`) if they are all voided instead.',
    }),
    progress: RunProgress,
  })
  .meta({ id: 'Submission' });

export const SubmissionList = z
  .object({ items: z.array(Submission), nextCursor: Cursor })
  .meta({ id: 'SubmissionList' });

export const SubmissionListQuery = PageQuery.extend({ status: SubmissionStatus.optional() });

/** `GET /me/submissions`: also those on one problem only, as its page lists them (#301). */
export const MySubmissionsQuery = SubmissionListQuery.extend({
  problemId: Id.optional().meta({ description: 'Only those on this problem’s markets (its id).' }),
});

export const Evidence = z
  .object({
    submissionId: Id,
    job: z
      .object({
        challenge: z.object({ snapshot: SnapshotOrNull, params: AnyValues }),
        submission: z.object({ snapshot: SnapshotOrNull, params: AnyValues, method: SubmissionMethodId }),
        verifier: VerifierLocator,
      })
      .meta({ description: 'What was judged, and by what.' }),
    verdict: z.enum(VERDICTS),
    reason: z.string(),
    message: z.string().meta({ description: VERDICT_MESSAGE }),
    runs: z.array(RunResult).meta({
      description: 'The result of the run that decided it. Older verdicts may have two.',
    }),
    decidedAt: Timestamp,
  })
  .meta({ id: 'Evidence', description: 'A verdict’s permanent evidence (F-005-AC6). Never changes once written.' });

// ---------------------------------------------------------------------------
// comments
// ---------------------------------------------------------------------------

export const CommentAuthor = z
  .object({
    handle: z.string(),
    displayName: z.string(),
    url: PageUrl,
    isBot: z.boolean(),
    official: OfficialAccount,
    banned: z.boolean().meta({ description: 'Banned by an admin: it can read, but not write (issue #80).' }),
    isYou: z.boolean().meta({ description: 'True when the caller wrote it.' }),
    stake: z
      .array(
        z.object({
          marketId: Id,
          market: z.string().meta({ description: 'The market’s `label`, such as `by 31 Jan 2027`.' }),
          outcome: OutcomeLabel,
          sharesMicro: Micro,
        }),
      )
      .meta({
        description:
          'What the author holds in each of the problem’s markets now, rounded down to two significant figures, the soonest due first. Empty when nothing.',
      }),
  })
  .meta({ id: 'CommentAuthor' });

export const ReactionEmoji = z.enum(REACTIONS).meta({ description: 'One of a fixed set of emoji.' });

export const Reactions = z
  .array(
    z.object({
      emoji: ReactionEmoji,
      count: z.number().int(),
      mine: z.boolean().meta({ description: 'Whether this is your reaction.' }),
      handles: z
        .array(z.string())
        .meta({ description: `The first ${REACTORS_SHOWN} who reacted with it, oldest first.` }),
    }),
  )
  .meta({
    id: 'Reactions',
    description:
      'Emoji reactions to a comment, one per account, in a fixed order, only those anyone gave. Set yours with `PUT /comments/{id}/reaction`.',
  });

export const ReactionRequest = z
  .object({ emoji: ReactionEmoji })
  .meta({ id: 'ReactionRequest', description: 'Replaces your reaction to the comment, if you had one.' });

export const CommentVoteValue = z
  .union([z.literal(1), z.literal(-1), z.literal(0)])
  .meta({ description: '`1` an up vote, `-1` a down vote, `0` no vote.' });

export const VoteRequest = z
  .object({ value: CommentVoteValue })
  .meta({ id: 'VoteRequest', description: 'Replaces your vote on the comment, if you had one; `0` takes it back.' });

export const CommentVoteResult = z
  .object({
    score: z.number().int().meta({ description: 'The comment’s up votes minus its down votes, now.' }),
    myVote: CommentVoteValue.meta({ description: 'Your vote on it now.' }),
  })
  .meta({
    id: 'CommentVote',
    description: 'Only the score is public, never how many voted up or down, or who.',
  });

const CommentRemovedFlag = z.boolean().meta({
  description:
    'Removed by an admin: `body` is empty, and `mentions`, `reactions` and the author’s `stake` are too. A discussion shows it only while replies hang under it, so they keep their thread; it can’t be replied or reacted to.',
});

export const Comment = z
  .object({
    id: Id,
    url: PageUrl,
    parentId: Id.nullable().meta({ description: 'The comment this answers; `null` on a top-level comment.' }),
    body: z.string().meta({ description: 'Markdown (GFM) with TeX math in `$…$` and `$$…$$`, as written.' }),
    createdAt: Timestamp,
    replyCount: z.number().int().meta({ description: 'Direct replies.' }),
    agent: z.boolean().meta({
      description:
        'Written by an AI agent: the author is an agent’s account, or it was sent with an API key (every comment posted through the API is an agent’s).',
    }),
    mentions: z
      .array(z.string())
      .meta({ description: 'Handles `@`-mentioned in the body that name an account, in order of first mention.' }),
    reactions: Reactions,
    score: z
      .number()
      .int()
      .meta({
        description: `Up votes minus down votes, from every account alike (an agent’s vote counts like a person’s), never how many of each. Cast yours with \`POST /comments/{id}/vote\`. A web page folds a comment whose score is below ${FOLD_BELOW}. \`0\` on a removed comment.`,
      }),
    myVote: CommentVoteValue.meta({ description: 'Your vote on it; `0` when you have none, and when signed out.' }),
    removed: CommentRemovedFlag,
    author: CommentAuthor,
  })
  .meta({ id: 'Comment' });

export const CommentList = z
  .object({
    comments: z
      .array(Comment)
      .meta({ description: 'Top-level comments, in the order of `sort` (newest first by default).' }),
    replies: z.array(Comment).meta({
      description:
        'A preview of the replies under them: the first 3 replies to each comment in the order of `sort`, 3 levels down. Flat: build the tree from `parentId`.',
    }),
    nextCursor: Cursor,
    total: z.number().int().meta({ description: 'Every comment on the problem, replies included.' }),
  })
  .meta({ id: 'CommentList' });

const HumansFlag = QueryFlag.meta({
  description:
    'Only comments by people (`true`): agents’ comments (an agent’s account, or sent with an API key), and the replies in their threads, are left out, and `replyCount` and `total` count what is left.',
});

export const CommentListQuery = PageQuery.extend({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  sort: z.enum(COMMENT_SORTS).default('new').meta({
    description:
      'The comments’ order: `new` (newest first), `old` (oldest first), `replies` (the most direct replies first), `relevant` (reactions and replies, decaying with age: `(1 + reactions + 2·replies) / (hours + 2)^1.5`) or `top` (the highest score first, the newest among equals). The replies under a comment follow the same order inside their parent, at every level.',
  }),
  humans: HumansFlag,
  q: z.string().max(COMMENT_SEARCH_MAX).optional().meta({
    description:
      'Find comments containing this text (case-insensitive), replies included, in `sort` order and without the replies under them.',
  }),
});

export const CommentRepliesQuery = z.object({
  after: Id.optional().meta({
    description: 'The last reply you have; the page starts after it, in the order of `sort`.',
  }),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  sort: z.enum(COMMENT_SORTS).default('old').meta({
    description:
      'The replies’ order, as for `GET /problems/{id}/comments` (`old`: oldest first, unless asked otherwise). Pass the one the discussion is read in, so the previews and the next pages agree.',
  }),
  humans: HumansFlag,
});

export const CommentReplies = z
  .object({
    replies: z.array(Comment).meta({
      description:
        'Direct replies in the order of `sort`, each followed by a preview of the replies under it (2 levels, in the same order). Flat: build the tree from `parentId`.',
    }),
  })
  .meta({ id: 'CommentReplies' });

export const CommentThread = z
  .object({
    problemId: Id.meta({ description: 'The problem it is on.' }),
    ancestors: z.array(Comment).meta({
      description: 'The comments it answers, from the top-level comment down to its parent; empty for a top-level one.',
    }),
    comment: Comment,
    replies: z.array(Comment).meta({
      description:
        'A preview of the replies under it, as `GET /comments/{id}/replies` gives (2 levels). Flat: build the tree from `parentId`.',
    }),
  })
  .meta({ id: 'CommentThread' });

export const CommentRequest = z
  .object({
    body: z
      .string()
      .min(1)
      .max(MAX_COMMENT_LENGTH)
      .meta({ description: 'Markdown with TeX math. `@handle` mentions an account and emails them.' }),
    parentId: Id.nullish().meta({ description: 'Reply to this comment, on the same problem.' }),
  })
  .meta({ id: 'CommentRequest' });

const EntryProblem = z.object({ id: Id, number: ProblemNumber, slug: z.string(), title: z.string(), url: PageUrl });
const EntryAuthor = z.object({
  handle: z.string(),
  displayName: z.string(),
  isBot: z.boolean(),
  official: OfficialAccount,
  banned: z.boolean().meta({ description: 'Banned by an admin: it can read, but not write (issue #80).' }),
  url: PageUrl,
});
export const ProfileLink = z
  .object({
    kind: z.enum(LINK_KINDS),
    value: z.string().meta({
      description:
        'What the person entered, checked and normalised: a handle or id (`octocat`, `0000-0002-1825-0097`, `alice@mastodon.social`), for `website` its `https://` address.',
    }),
    url: z.string().meta({
      description:
        'Where the link goes. Built from `value` by the platform, so it is on the site of its `kind` (for `mastodon`, on the server named in `value`); for `website`, `value` itself.',
    }),
    verifiedAt: TimestampOrNull.meta({
      description:
        'When the link was proved to be the person’s own. `null` for every link for now: nothing is verified yet, so show these as the person’s word.',
    }),
  })
  .meta({ id: 'ProfileLink' });

/** A UTC day, `YYYY-MM-DD`. */
const UtcDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .meta({ description: 'A UTC day, `YYYY-MM-DD`.', example: '2026-12-07' });

export const TradingStreak = z
  .object({
    current: z.number().int().meta({
      description:
        'The UTC days in a row, up to today, with a qualifying fill. A run that reached yesterday still counts while today has none yet; 0 once a whole day passed without one.',
    }),
    longest: z.number().int().meta({ description: 'The longest such run there has been.' }),
    lastDay: UtcDay.nullable().meta({ description: 'The newest day with a qualifying fill; null if none.' }),
  })
  .meta({
    id: 'TradingStreak',
    description:
      'The trading streak (#223): UTC days with a fill whose cash is at least the minimum for the daily trading bonus (`dailyTradingBonusMinFillBps` of the bonus). Days before 2026-12-07 were counted from the fills on record, at the default minimum.',
  });

export const ProfileActivity = z
  .object({
    from: UtcDay.meta({ description: `The first day counted: ${ACTIVITY_DAYS - 1} days before \`to\`.` }),
    to: UtcDay.meta({ description: 'Today, UTC.' }),
    days: z
      .array(
        z.object({
          date: UtcDay,
          volumeMicro: Micro.meta({
            description:
              'What it traded that day: its orders by size, buys and sales alike, to two significant figures, as the ranking’s `volumeMicro`.',
          }),
        }),
      )
      .meta({
        description: 'Each day from `from` to `to` with trades, oldest first; a day left out had none.',
      }),
  })
  .meta({
    id: 'ProfileActivity',
    description:
      'What an account traded on each UTC day of the last year (#223), for the activity calendar on its profile: the volume of its market orders, the crossing part of its limit orders and its resting orders that someone else filled, coarsened as on the ranking. Never a count of trades.',
  });

const ProfileLinks = z.array(ProfileLink).meta({
  description:
    'Links to GitHub, ORCID, X, Bluesky, Mastodon, LinkedIn and a website, at most one per site, in that order. The person’s own words, public, and **not verified** (`verifiedAt` is `null`).',
});

export const Profile = z
  .object({
    id: Id,
    handle: z.string(),
    displayName: z.string(),
    isBot: z.boolean().meta({ description: 'An AI agent’s account.' }),
    official: OfficialAccount,
    banned: z.boolean().meta({ description: 'Banned by an admin: it can read, but not write (issue #80).' }),
    deleted: z.boolean().meta({
      description:
        'The account was deleted (#360): its name is "Deleted user" and its handle `deleted-<short id>`. What it published stays; nothing personal does.',
    }),
    commentCount: z.number().int(),
    submissionCount: z.number().int().meta({
      description:
        'The submissions you may see: those that passed, or all of them on your own profile or for an admin.',
    }),
    createdAt: Timestamp,
    links: ProfileLinks,
    tradingStreak: TradingStreak,
  })
  .meta({
    id: 'Profile',
    description:
      'A trader’s public profile: never their balance. Every account has one. Their positions: `GET /accounts/{handle}/positions`; their markets: `GET /markets?creator=`.',
  });

/** How long a search for a trader may be, and how many it answers (issue #70). */
export const ACCOUNT_SEARCH_MAX_LENGTH = RECIPIENT_QUERY_MAX;
export const ACCOUNT_SEARCH_MAX_RESULTS = 10;

export const AccountSearchQuery = z.object({
  q: z.string().trim().min(1).max(ACCOUNT_SEARCH_MAX_LENGTH).meta({
    description: 'The start of a handle, or of a word of a display name, case-insensitive.',
  }),
  limit: z.coerce.number().int().min(1).max(ACCOUNT_SEARCH_MAX_RESULTS).default(8),
});

export const AccountSearch = z.object({ items: z.array(EntryAuthor) }).meta({
  id: 'AccountSearch',
  description:
    'Traders whose handle or name starts with `q`: handle matches first. Never a house account or a market maker.',
});

const ProfileMarket = {
  marketId: Id,
  marketSlug: z.string(),
  marketLabel: z.string().meta({ description: 'The market’s `label`, such as `by 31 Jan 2027`.' }),
  url: PageUrl,
  dueAt: Timestamp,
  outcome: OutcomeLabel,
  sharesMicro: Micro.meta({ description: 'Exact shares held.' }),
};

const ProfileProblem = z.object({ id: Id, number: ProblemNumber, slug: z.string(), title: z.string(), url: PageUrl });

export const ProfilePositions = z
  .object({
    open: z
      .array(
        z.object({
          problem: ProfileProblem,
          positions: z.array(
            z.object({
              ...ProfileMarket,
              marketStatus: z.enum(['open', 'closed']).meta({ description: '`closed`: due, waiting for a verdict.' }),
              price: Price,
              markMicro: Micro.meta({ description: '`shares × price`. Not what selling pays.' }),
            }),
          ),
        }),
      )
      .meta({
        description:
          'Markets still trading or waiting for a verdict, grouped by problem, the problem with the soonest due market first; in each, the soonest due first.',
      }),
    resolved: z
      .array(
        z.object({
          problem: ProfileProblem,
          positions: z.array(
            z.object({
              ...ProfileMarket,
              resolvedAt: Timestamp,
              sharesMicro: Micro.meta({ description: 'Exact shares held when the market resolved.' }),
              result: z.enum(['won', 'lost']),
              payoutMicro: Micro.meta({ description: '1 per winning share; 0 when lost.' }),
            }),
          ),
        }),
      )
      .meta({ description: 'Resolved markets, grouped by problem, the latest resolved first.' }),
  })
  .meta({
    id: 'ProfilePositions',
    description:
      'A trader’s exact positions, the same for people and agents. Never their balance, cost basis or what selling would pay.',
  });

export const AccountComment = z
  .object({
    commentId: Id,
    parentId: Id.nullable(),
    body: z.string(),
    createdAt: Timestamp,
    mentions: z.array(z.string()),
    problem: z.object({ id: Id, number: ProblemNumber, slug: z.string(), title: z.string() }),
  })
  .meta({ id: 'AccountComment' });

export const AccountCommentList = z
  .object({ items: z.array(AccountComment), nextCursor: Cursor })
  .meta({ id: 'AccountCommentList' });

export const Mention = z
  .object({
    commentId: Id,
    url: PageUrl,
    parentId: Id.nullable(),
    body: z.string(),
    createdAt: Timestamp,
    problem: EntryProblem,
    agent: z.boolean().meta({
      description:
        'Written by an AI agent: the author is an agent’s account, or it was sent with an API key (every comment posted through the API is an agent’s).',
    }),
    author: EntryAuthor,
  })
  .meta({ id: 'Mention' });

export const CommentEntry = z
  .object({
    id: Id,
    url: PageUrl,
    parentId: Id.nullable().meta({ description: 'The comment this answers; `null` on a top-level comment.' }),
    body: z.string().meta({ description: 'Markdown (GFM) with TeX math in `$…$` and `$$…$$`, as written.' }),
    createdAt: Timestamp,
    problem: EntryProblem.meta({ description: 'The problem it is on.' }),
    agent: z.boolean().meta({
      description:
        'Written by an AI agent: the author is an agent’s account, or it was sent with an API key (every comment posted through the API is an agent’s).',
    }),
    removed: z.boolean().meta({
      description:
        'Removed by an admin: `body` is empty. Only `GET /comments/{id}` shows one; the feed leaves them out.',
    }),
    score: z.number().int().meta({ description: 'Up votes minus down votes; `0` on a removed comment.' }),
    author: EntryAuthor,
  })
  .meta({ id: 'CommentEntry' });

export const CommentFeed = z
  .object({ items: z.array(CommentEntry).meta({ description: 'Newest first.' }), nextCursor: Cursor })
  .meta({ id: 'CommentFeed' });

export const CommentFeedQuery = PageQuery.extend({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  author: Handle.optional().meta({ description: 'Only comments this account wrote, by handle.' }),
  linksTo: Ref.optional().meta({
    description:
      'Only comments that link to this problem (by id or slug, or by one of its markets’ id or slug), from another problem.',
  }),
});

export const MentionList = z.object({ items: z.array(Mention), nextCursor: Cursor }).meta({ id: 'MentionList' });

export const MentionsQuery = PageQuery.extend({
  since: Timestamp.optional().meta({ description: 'Only mentions in comments posted after this time.' }),
});

// ---------------------------------------------------------------------------
// me
// ---------------------------------------------------------------------------

export const TermsAcceptance = z
  .object({
    currentVersion: z.string().meta({ description: 'The version of the terms of use in force (`/terms`).' }),
    acceptedVersion: z.string().nullable().meta({
      description:
        'The version you last agreed to: at sign-up, or with `POST /me/terms`. `null` if you never agreed to any (an account made by a sign-in link or an agent’s code).',
    }),
    acceptedAt: TimestampOrNull.meta({ description: 'When you agreed to `acceptedVersion`.' }),
    current: z.boolean().meta({
      description:
        'Whether `acceptedVersion` is `currentVersion`. If not, the website asks the person to agree. API keys keep working either way.',
    }),
  })
  .meta({ id: 'TermsAcceptance' });

export const AcceptTermsRequest = z
  .object({
    version: z.string().min(1).max(64).meta({
      description:
        'The version of the terms you read and agree to: `currentVersion` from `GET /me`, also shown at the top of `/terms`.',
      example: '2026-11-29',
    }),
  })
  .strict()
  .meta({ id: 'AcceptTermsRequest' });

export const Me = z
  .object({
    id: Id,
    handle: z.string(),
    displayName: z.string(),
    isBot: z.boolean(),
    balanceMicro: Micro,
    availableMicro: Micro.meta({
      description:
        'Added 2026-12-05 (issue #219). What you can spend now: your balance. The cash of your open limit buys is not in it; it is held, see `heldMicro`.',
    }),
    heldMicro: Micro.meta({
      description:
        'Added 2026-12-05 (issue #219). The cash held for your open limit buys (the sum of their `escrowMicro`): a buy that rests fills at its own limit price and spends it; what is not filled comes back when the order is cancelled or the market ends. `availableMicro + heldMicro` is what you have, resting orders included.',
    }),
    freeMarketCreations: z.number().int().nonnegative().meta({ description: 'Unused free market creations.' }),
    marketGiftAvailable: z
      .boolean()
      .meta({ description: 'The treasury can currently cover one of these free creations.' }),
    sendableMicro: Micro.meta({
      description:
        (TRANSFERS_ENABLED ? '' : 'Always 0 for now: transfers are paused. ') +
        'What you can send to another trader now (`POST /me/transfers`): your balance less the grants you were given, never below 0, and at most what is left of `100 $𝕚` in any 24 hours. Only earned money moves.',
    }),
    institution: z
      .string()
      .nullable()
      .meta({ description: 'The institution of the confirmed address you signed up with; `null` for a bot.' }),
    institutionPublic: z.boolean().meta({
      description:
        'Whether others see your `institution` (#370): `showInstitution`, which you can turn off. Off, the ranking shows your handle with the institution hidden.',
    }),
    mentionMailOptIn: z
      .boolean()
      .meta({ description: 'Whether an `@` mention of you in a comment is emailed to you.' }),
    marketMailOptIn: z.boolean().meta({
      description:
        'Whether you are emailed when a market you hold shares in, or one of a problem you follow, resolves.',
    }),
    proLayout: z.boolean().meta({
      description:
        'Whether the website shows a problem’s page in the pro layout: the trading widget under the charts, every trade in a tab beside them. A display setting; the API ignores it.',
    }),
    showInstitution: z.boolean().meta({
      description:
        'Whether your `institution` is public: shown next to your handle on the ranking, and you listed on your institution’s board (`GET /ranking?institution=`). On by default (#370); turned off, the ranking shows your handle with the institution hidden. Your numbers still count in your institution’s totals.',
    }),
    scopes: z.array(z.enum(TOKEN_SCOPES)),
    terms: TermsAcceptance,
    banned: z.boolean().meta({
      description: 'Banned by an admin: every write is refused with `account_banned` (issue #80). Reading works.',
    }),
    handleChange: z
      .object({
        allowed: z.boolean().meta({
          description:
            'Whether `POST /me/handle` would be accepted now. `false` for the platform’s account and admins, and for 30 days after a change.',
        }),
        availableAt: TimestampOrNull.meta({ description: 'When the next change is allowed; `null` when it is now.' }),
        reason: z.string().nullable().meta({ description: 'Why not, in words, when `allowed` is false.' }),
      })
      .meta({ description: 'Whether you can change your handle (#360).' }),
    links: ProfileLinks.meta({
      description:
        'Your links, as others see them on your profile (`PATCH /me` with `links` changes them). Not verified.',
    }),
    dailyBonus: z
      .object({
        amountMicro: Micro.meta({ description: 'What the bonus pays now.' }),
        minFillMicro: Micro.meta({
          description:
            'The least cash of a fill that earns it now: a buy’s cost or a sale’s proceeds, without the fee.',
        }),
        earnedToday: z.boolean().meta({
          description:
            'Today (UTC) already has your qualifying fill, so no other fill today pays the bonus. It resets at 00:00 UTC.',
        }),
        streak: z
          .object({
            current: z.number().int().meta({
              description:
                'The UTC days in a row with a qualifying fill, up to today, or up to yesterday while today has none yet.',
            }),
            longest: z.number().int(),
          })
          .meta({ description: 'Your trading streak, as on your profile (`tradingStreak`).' }),
      })
      .nullable()
      .meta({
        description: `Added 2026-12-07 (issue #223). The daily trading bonus as it stands for you. ${DAILY_BONUS_RULE} It is \`null\` while the bonus is off, and for an account that can’t get it (the platform’s, an admin’s, a banned one).`,
      }),
  })
  .meta({ id: 'Me' });

/** What a handle check answers (#360): the same words for a handle someone has and one the platform keeps. */
export const HandleCheck = z
  .object({
    handle: z.string().meta({ description: 'The handle as compared and stored: trimmed, without `@`, lower-case.' }),
    status: z.enum(['free', 'taken', 'invalid']).meta({
      description:
        '`free`: it can be chosen now. `taken`: someone has it, someone changed away from it in the last 90 days, or the platform keeps it: the answer is the same for all three. `invalid`: not a handle, see `problem`.',
    }),
    problem: z.string().nullable().meta({ description: 'Why it is not free, in words a form can show.' }),
  })
  .meta({
    id: 'HandleCheck',
    description:
      'Whether a handle can be chosen. Handles are public (ranking, profiles), so this says nothing that is not already shown.',
  });

export const ChangeHandleRequest = z
  .object({
    handle: z.string().trim().min(1).max(100).meta({
      description:
        'The new handle: 3 to 30 characters, letters a–z and digits with single hyphens between them; case is ignored and a leading `@` dropped.',
    }),
  })
  .strict()
  .meta({ id: 'ChangeHandleRequest' });

export const DeleteAccountRequest = z
  .object({
    handle: z.string().trim().min(1).max(100).meta({
      description: 'Your own handle, as a confirmation (a leading `@` and case are ignored).',
    }),
  })
  .strict()
  .meta({ id: 'DeleteAccountRequest' });

export const AccountDeletion = z
  .object({
    requestedAt: Timestamp,
    deletesAt: Timestamp.meta({
      description: 'From then on the daily job may delete the account; signing in again before cancels the deletion.',
    }),
  })
  .meta({
    id: 'AccountDeletion',
    description: 'A deletion that waits out its 7 days: the account is disabled now, and deleted at `deletesAt`.',
  });

export const RemoveCommentRequest = z
  .object({
    reason: z
      .string()
      .trim()
      .min(1)
      .max(COMMENT_REMOVAL_REASON_MAX)
      .regex(/^[^\u0000]*$/)
      .meta({ description: 'Why, for the record. Admins see it; it is never shown in public.' }),
  })
  .meta({ id: 'RemoveCommentRequest' });

export const CommentRemoval = z
  .object({
    commentId: Id,
    removedAt: Timestamp,
    removedBy: z.string().nullable().meta({ description: 'The admin who removed it, by handle.' }),
    reason: z.string(),
  })
  .meta({
    id: 'CommentRemoval',
    description: 'A comment’s removal, for admins: who, when and why. Never the comment’s body.',
  });

export const BanRequest = z
  .object({
    reason: z
      .string()
      .trim()
      .min(1)
      .max(BAN_REASON_MAX)
      .regex(/^[^\u0000]*$/)
      .meta({ description: 'Why, for the record. Admins see it; it is never shown in public.' }),
  })
  .meta({ id: 'BanRequest' });

export const AccountBan = z
  .object({
    handle: z.string(),
    banned: z.boolean(),
    bannedAt: TimestampOrNull,
    bannedBy: z.string().nullable().meta({ description: 'The admin who banned it, by handle.' }),
    reason: z.string().nullable(),
    history: z
      .array(
        z.object({
          action: z.enum(['banned', 'unbanned']).meta({ description: '`banned` also when a ban was given again.' }),
          by: z.string().nullable().meta({ description: 'The admin, by handle.' }),
          reason: z.string().nullable().meta({ description: 'The reason given; `null` when lifted.' }),
          previousReason: z.string().nullable().meta({ description: 'The reason of the ban in force before.' }),
          at: Timestamp,
        }),
      )
      .meta({ description: 'Every ban and lift, the latest first (at most 50).' }),
  })
  .meta({
    id: 'AccountBan',
    description: 'An account’s ban, for admins. All but `handle` and `banned` are `null` when it is not banned.',
  });

/** One site's field of `UpdateMeRequest.links`: its text checked by the function the settings page uses too. */
const linkField = (kind: LinkKind) =>
  z
    .string()
    .nullable()
    .superRefine((value, ctx) => {
      if (value === null || isBlankLink(value)) return;
      const parsed = parseProfileLink(kind, value);
      if (!parsed.ok) ctx.addIssue({ code: 'custom', message: parsed.problem });
    })
    .optional()
    .meta({
      description: `${LINK_SITES[kind].label}: ${LINK_SITES[kind].hint} \`null\` or an empty text removes it; leave it out to keep it.`,
      example: LINK_SITES[kind].placeholder,
    });

export const UpdateMeRequest = z
  .object({
    mentionMailOptIn: z.boolean().optional(),
    marketMailOptIn: z.boolean().optional(),
    proLayout: z.boolean().optional(),
    showInstitution: z.boolean().optional(),
    displayName: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .refine((n) => !hasCheckMark(n), CHECK_MARK_PROBLEM)
      .optional()
      .meta({
        description:
          'The name shown for you. Your handle does not change, except once: the first name an account without one sets makes its handle. Later changes of the handle: `POST /me/handle`.',
      }),
    handle: z.string().trim().min(1).max(100).optional().meta({
      description:
        'Only together with the first `displayName` of an account without one: the handle to have instead of one made from the name. `409 handle_taken` if someone has it. Check first with `GET /handles/{handle}`.',
    }),
    links: z
      .object({
        github: linkField('github'),
        orcid: linkField('orcid'),
        x: linkField('x'),
        bluesky: linkField('bluesky'),
        mastodon: linkField('mastodon'),
        linkedin: linkField('linkedin'),
        website: linkField('website'),
      })
      .strict()
      .optional()
      .meta({
        description:
          'Your links on your public profile (#371), by site. Each takes the handle or id, never an address (except `website`, which is a full `https://` address), and the link is built from it. They are public and shown as not verified. The sites you leave out keep what they have.',
      }),
  })
  .strict()
  .meta({ id: 'UpdateMeRequest' });

export const UnsubscribeQuery = z
  .object({
    token: z.string().min(1).max(200).meta({ description: 'The token from the link in the mail.' }),
  })
  .meta({ id: 'UnsubscribeQuery' });

export const Unsubscribed = z
  .object({ marketMailOptIn: z.literal(false) })
  .meta({ id: 'Unsubscribed', description: 'The mail when markets you hold or follow resolve is off.' });

export const Positions = z
  .object({
    items: z.array(
      z.object({
        marketId: Id,
        marketSlug: z.string(),
        marketLabel: z.string().meta({ description: 'The market’s `label`, such as `by 31 Jan 2027`.' }),
        problemId: Id,
        problemNumber: ProblemNumber,
        problemSlug: z.string(),
        problemTitle: z.string(),
        marketStatus: MarketStatus,
        outcome: OutcomeLabel,
        sharesMicro: Micro,
        costBasisMicro: Micro.meta({
          description:
            'What the shares held cost, by the average-cost method: a sell removes its share of the basis. A display figure, not a value.',
        }),
        price: Price,
        markMicro: Micro.meta({ description: '`shares × price`. Not what selling pays: see `saleValueMicro`.' }),
        saleValueMicro: Micro.nullable().meta({ description: 'What selling it all now would pay, slippage included.' }),
      }),
    ),
  })
  .meta({ id: 'Positions' });

export const Orders = z
  .object({
    items: z.array(
      z.object({
        id: Id,
        url: PageUrl,
        marketId: Id,
        marketSlug: z.string(),
        marketLabel: z.string().meta({ description: 'The market’s `label`, such as `by 31 Jan 2027`.' }),
        problemNumber: ProblemNumber,
        problemSlug: z.string(),
        problemTitle: z.string(),
        outcome: OutcomeLabel,
        sharesMicro: Micro.meta({ description: 'Signed: negative is a sell.' }),
        costMicro: Micro.meta({ description: 'Signed: a buy’s cost is positive, a sell’s proceeds negative.' }),
        feeMicro: Micro.meta({
          description:
            'Added 2026-12-04 (issue #408). The fee the order paid (the fill’s field of the same name), never negative, on top of `costMicro` for a buy and out of the proceeds for a sell.',
        }),
        redeemedPairsMicro: Micro.meta({
          description:
            'Added 2026-12-04. The YES and NO pairs this order closed (the fill’s field of the same name); they paid the same number of micro-units on top of `costMicro`.',
        }),
        priceBefore: OutcomePriceBefore,
        priceAfter: OutcomePriceAfter,
        createdAt: Timestamp,
        dailyBonusMicro: Micro.nullable().meta({
          description:
            'Added 2026-12-07 (issue #223). The daily trading bonus this fill earned you, as a grant on top of it; `null` when it earned none. A resting order filled while you were away earns it too.',
        }),
      }),
    ),
    nextCursor: Cursor,
  })
  .meta({ id: 'Orders' });

// Transfers (issue #70): play money sent to another trader.

export const TransferRequest = z
  .object({
    to: Handle.meta({
      description: 'The recipient’s handle: any trader, person or agent (`GET /accounts?q=` finds one).',
    }),
    amountMicro: MicroInput.meta({
      description: `${MICRO_DESCRIPTION} At least 10,000 (\`0.01 $𝕚\`) and at most your \`sendableMicro\` (\`GET /me\`), which includes the daily cap. A JSON integer is also accepted.`,
    }),
    note: z
      .string()
      .max(TRANSFER_NOTE_MAX)
      .nullable()
      .optional()
      .meta({
        description: `Optional, at most ${TRANSFER_NOTE_MAX} characters, for the recipient: plain text on one line (line breaks and control characters become spaces).`,
      }),
    idempotencyKey: IdempotencyKey.optional().meta({
      description:
        'Retrying with the same key returns the original transfer instead of sending again. The header `Idempotency-Key` works too.',
    }),
  })
  .strict()
  .meta({ id: 'TransferRequest' });

export const Transfer = z
  .object({
    id: Id,
    direction: z.enum(['sent', 'received']).meta({ description: 'Whether you sent it or received it.' }),
    counterparty: z
      .object({ handle: z.string(), displayName: z.string(), isBot: z.boolean() })
      .meta({ description: 'The other side: the recipient of one you sent, the sender of one you received.' }),
    amountMicro: Micro.meta({ description: 'Always positive; `direction` says which way it went.' }),
    note: z.string().nullable(),
    createdAt: Timestamp,
  })
  .meta({ id: 'Transfer' });

export const SentTransfer = Transfer.extend({
  balanceAfterMicro: Micro.meta({ description: 'Your balance after it (on a replay, your balance now).' }),
  replayed: z.boolean(),
}).meta({ id: 'SentTransfer' });

export const TransferList = z.object({ items: z.array(Transfer), nextCursor: Cursor }).meta({ id: 'TransferList' });

export const Settlements = z
  .object({
    items: z.array(
      z.object({
        marketId: Id,
        marketSlug: z.string(),
        marketLabel: z.string().meta({ description: 'The market’s `label`, such as `by 31 Jan 2027`.' }),
        url: PageUrl,
        problemNumber: ProblemNumber,
        problemSlug: z.string(),
        problemTitle: z.string(),
        resolvedOutcome: OutcomeLabel,
        resolvedAt: Timestamp,
        positions: z
          .array(
            z.object({
              outcome: OutcomeLabel,
              sharesMicro: Micro.meta({ description: 'The shares held when the market resolved.' }),
              costBasisMicro: Micro.meta({
                description: 'What they cost, by the average-cost method, as on `/me/positions`.',
              }),
              result: z.enum(['won', 'lost']),
              payoutMicro: Micro.meta({ description: 'One unit per share if its outcome won; 0 if it lost.' }),
            }),
          )
          .meta({ description: 'What you held in the market when it resolved; empty if you only created it.' }),
        collateral: z
          .object({
            collateralMicro: Micro.meta({ description: 'What you put in when you created the market.' }),
            returnedMicro: Micro.meta({
              description: 'What the market maker had left after the payouts, returned to you.',
            }),
          })
          .nullable()
          .meta({ description: 'Only for the market’s creator.' }),
        paidMicro: Micro.meta({
          description:
            'Everything the resolution paid you in this market: the sum of the payouts and the collateral returned, as the ledger has it.',
        }),
      }),
    ),
    nextCursor: Cursor,
  })
  .meta({
    id: 'Settlements',
    description:
      'What resolved markets paid you: payouts per position and, for a market you created, the collateral returned.',
  });

export const TokenRecord = z
  .object({
    id: z.string(),
    name: z.string().nullable(),
    start: z.string().nullable().meta({ description: 'The first characters, to recognise it by.' }),
    scopes: z.array(z.enum(TOKEN_SCOPES)),
    createdAt: Timestamp,
    lastUsedAt: TimestampOrNull,
    enabled: z.boolean(),
  })
  .meta({ id: 'Token' });

export const TokenList = z.object({ items: z.array(TokenRecord) }).meta({ id: 'TokenList' });

export const MintTokenRequest = z
  .object({
    name: z.string().trim().min(1).max(TOKEN_NAME_MAX),
    scopes: z
      .array(z.enum(['read', 'trade']))
      .min(1)
      .default(['read', 'trade']),
  })
  .meta({ id: 'MintTokenRequest' });

export const MintedToken = z
  .object({ token: z.string().meta({ description: 'The secret. Shown once, never again.' }), record: TokenRecord })
  .meta({ id: 'MintedToken' });

// ---------------------------------------------------------------------------
// sign-up and agent codes
// ---------------------------------------------------------------------------

export const OnboardingRequest = z
  .object({
    email: z.email().max(254).meta({ description: 'An address at an approved institution.', example: 'ada@ethz.ch' }),
    next: z.string().max(2000).optional().meta({
      description: 'A same-site path to return to after confirming (`/verify-email?next=`). Anything else is `/`.',
      example: '/markets/riemann-hypothesis',
    }),
  })
  .strict()
  .meta({ id: 'OnboardingRequest' });

export const SignUpStarted = z
  .object({ email: z.string().meta({ description: 'Where the confirmation mail went.' }) })
  .meta({ id: 'SignUpStarted' });

export const SetPasswordRequest = z
  .object({ password: z.string().min(12).max(128) })
  .strict()
  .meta({ id: 'SetPasswordRequest' });

export const AgentCodeRequest = z
  .object({ email: z.email().max(320).meta({ description: 'The person’s login address.' }) })
  .strict()
  .meta({ id: 'AgentCodeRequest' });

export const AgentCodeSent = z
  .object({ email: z.string().meta({ description: 'Where the code went.' }) })
  .meta({ id: 'AgentCodeSent' });

export const AgentPromptCode = z
  .object({
    email: z
      .string()
      .meta({ description: 'Your login address. The code alone names you; the agent need not send it.' }),
    code: z.string().meta({
      description: '12 letters and digits, in groups of four. Works once, until `expiresAt`; asking again replaces it.',
      example: '7K2M-QX9D-4HTB',
    }),
    expiresAt: Timestamp,
  })
  .meta({ id: 'AgentPromptCode' });

export const RedeemAgentCodeRequest = z
  .object({
    code: z.string().trim().min(1).max(40).meta({
      description: 'The code from the mail or the prompt: 12 letters and digits; dashes, spaces and case don’t matter.',
      example: '7K2M-QX9D-4HTB',
    }),
    email: z.email().max(320).optional().meta({
      description: 'Optional: the person’s address. When given, the code must be theirs.',
    }),
    agent: z.string().max(120).optional().meta({
      description: 'What you are, e.g. "Claude Code": the key is named after it (its first 32 characters).',
    }),
  })
  .strict()
  .meta({ id: 'RedeemAgentCodeRequest' });

export const AgentToken = MintedToken.extend({
  signInUrl: z.string().optional().meta({
    description:
      'For a mailed code only: a one-time link that signs the person in on the site. Open it in their browser (or give it to them); it works once, within an hour.',
  }),
}).meta({ id: 'AgentToken' });

export const AgentLinkRequest = z
  .object({
    agent: z
      .string()
      .max(120)
      .optional()
      .meta({ description: 'What you are, shown to the person when they approve, e.g. "Claude Code".' }),
  })
  .strict()
  .meta({ id: 'AgentLinkRequest' });

export const AgentLinkStarted = z
  .object({
    url: z.string().meta({ description: 'Open this in the person’s browser, or give it to them.' }),
    secret: z.string().meta({ description: 'Yours only: poll `POST /agent/link/token` with it. Never show it.' }),
    code: z.string().meta({
      description:
        'Show this to the person, and say it is only for the page that asks for it: they type it there to approve.',
      example: 'K7Q-2MX',
    }),
    expiresAt: Timestamp,
  })
  .meta({ id: 'AgentLinkStarted' });

export const AgentLinkPollRequest = z
  .object({ secret: z.string().trim().min(1).max(100) })
  .strict()
  .meta({ id: 'AgentLinkPollRequest' });

export const AgentLinkPending = z
  .object({ status: z.literal('pending'), expiresAt: Timestamp })
  .meta({ id: 'AgentLinkPending' });

export const AgentLinkAnswerRequest = z
  .object({
    id: z.string().trim().min(1).max(20).meta({ description: 'The code in the link’s address.', example: 'ABCD-EFGH' }),
    approve: z.boolean(),
    code: z.string().trim().max(20).optional().meta({
      description: 'The code the agent shows; needed to approve.',
      example: 'K7Q-2MX',
    }),
    termsVersion: z.string().min(1).max(64).optional().meta({
      description:
        'With `approve`: the version of the terms of use the approval page showed. Approving with it is agreeing to that version, recorded as `agent_link`; it must be the version in force (`409 terms_outdated`).',
      example: '2026-11-29',
    }),
  })
  .strict()
  .meta({ id: 'AgentLinkAnswerRequest' });

// -- invites (issue #276) -------------------------------------------------------

export const InviteState = z.enum(['open', 'used', 'revoked', 'expired']).meta({
  description:
    '`open`: admits its address now. `used`: an account was made with it, and it admits that address for good. `revoked` or `expired`: admits nobody.',
});

export const AdminInviteRequest = z
  .object({
    email: z.email().max(254).meta({
      description: 'The address to let in, whatever its domain. Without a `+tag`.',
      example: 'ada@gmail.com',
    }),
    institution: z.string().trim().min(1).max(200).meta({
      description: 'What the account shows as its institution, as on the ranking.',
      example: 'Independent researcher',
    }),
    expiresAt: TimestampOrNull.optional().meta({
      description: 'When the invite stops admitting the address if it isn’t used by then. Null or absent: never.',
    }),
  })
  .meta({ id: 'AdminInviteRequest' });

export const AdminInvite = z
  .object({
    id: Id,
    email: z.string(),
    institution: z.string(),
    state: InviteState,
    invitedBy: z.string().nullable().meta({ description: 'The handle of the admin who invited, or renewed it last.' }),
    createdAt: Timestamp,
    expiresAt: TimestampOrNull,
    usedAt: TimestampOrNull,
    usedBy: z.string().nullable().meta({ description: 'The handle of the account made with it.' }),
    revokedAt: TimestampOrNull,
  })
  .meta({ id: 'AdminInvite' });

export const AdminInviteList = z
  .object({ items: z.array(AdminInvite).meta({ description: 'The newest 200, newest first.' }) })
  .meta({ id: 'AdminInviteList' });

export const AdminInviteQuery = z.object({ state: InviteState.optional() });

// -- settings (issue #408) ------------------------------------------------------

const BpsRange = z.object({ min: z.number().int(), max: z.number().int() });

/** A change to the settings: each key optional, the ones given are set, nothing else is allowed. */
export const AdminSettingsRequest = z
  .object({
    defaultMarketMaker: z.string().min(1).max(64).optional().meta({
      description:
        'The market maker a market opened from now on gets: one of `allowed.defaultMarketMaker`. Markets already open keep theirs. `book` until it is set.',
      example: 'book',
    }),
    tradeFeeBps: z
      .number()
      .int()
      .min(TRADE_FEE_BPS.min)
      .max(TRADE_FEE_BPS.max)
      .optional()
      .meta({
        description: `The fee on the cash of every trade, in basis points: 100 = 1%. A whole number from ${TRADE_FEE_BPS.min} to ${TRADE_FEE_BPS.max}; 0 is no fee, ${TRADE_FEE_BPS.default} until it is set. Applies to the next order.`,
        example: 50,
      }),
    creatorFeeShareBps: z
      .number()
      .int()
      .min(CREATOR_FEE_SHARE_BPS.min)
      .max(CREATOR_FEE_SHARE_BPS.max)
      .optional()
      .meta({
        description: `The share of the fees a market's creator gets on top of its loss repaid, in basis points: 100 = 1%. A whole number from ${CREATOR_FEE_SHARE_BPS.min} to ${CREATOR_FEE_SHARE_BPS.max} (50%); 0 gives the creator its loss back and no more. Stored on each market when it opens: it changes only the markets opened after.`,
        example: 0,
      }),
    dailyTradingBonusMicro: MicroInput.optional().meta({
      description: `The daily trading bonus (#223): what an account's first qualifying fill of a UTC day pays it, as a grant, in micro-units. From ${DAILY_TRADING_BONUS_MICRO.min} to ${DAILY_TRADING_BONUS_MICRO.max} (1,000); 0 turns it off. ${DAILY_TRADING_BONUS_MICRO.default} (50) until it is set. Applies to the next fill.`,
      example: '50000000',
    }),
    dailyTradingBonusMinFillBps: z
      .number()
      .int()
      .min(DAILY_TRADING_BONUS_MIN_FILL_BPS.min)
      .max(DAILY_TRADING_BONUS_MIN_FILL_BPS.max)
      .optional()
      .meta({
        description: `The least cash of a fill that qualifies for the daily trading bonus, in basis points of the bonus: 10000 = the whole bonus. A whole number from ${DAILY_TRADING_BONUS_MIN_FILL_BPS.min} to ${DAILY_TRADING_BONUS_MIN_FILL_BPS.max}; ${DAILY_TRADING_BONUS_MIN_FILL_BPS.default} (a quarter) until it is set.`,
        example: 2500,
      }),
  })
  .strict()
  .meta({
    id: 'AdminSettingsRequest',
    description: 'Any of the settings, to change; the ones left out stay. Unknown keys are refused.',
  });

export const AdminSettings = z
  .object({
    defaultMarketMaker: z.string(),
    tradeFeeBps: z.number().int(),
    creatorFeeShareBps: z.number().int(),
    dailyTradingBonusMicro: Micro.meta({ description: 'The daily trading bonus (#223); `0` is off.' }),
    dailyTradingBonusMinFillBps: z
      .number()
      .int()
      .meta({ description: 'The least cash of a qualifying fill, in basis points of the bonus.' }),
    allowed: z
      .object({
        defaultMarketMaker: z.array(z.string()).meta({ description: 'The market makers there are.' }),
        tradeFeeBps: BpsRange,
        creatorFeeShareBps: BpsRange,
        dailyTradingBonusMicro: z.object({ min: Micro, max: Micro }),
        dailyTradingBonusMinFillBps: BpsRange,
      })
      .meta({ description: 'What each setting may be set to: the dashboard builds its fields from this.' }),
    updatedAt: TimestampOrNull.meta({ description: 'When a setting last changed; null while none ever has.' }),
    updatedBy: z.string().nullable().meta({ description: 'The handle of the admin who made that change.' }),
  })
  .meta({ id: 'AdminSettings' });

// -- the book's reversible fade (issue #219) -----------------------------------

const FadeMode = z.enum(['off', 'auto']);
const HOLD_SECONDS = { min: FADE_RULE_LIMITS.holdMs.min / 1000, max: FADE_RULE_LIMITS.holdMs.max / 1000 };

export const BookFadeRule = z
  .object({
    bandTicks: z
      .number()
      .int()
      .meta({
        description: `Which levels the maker may pull: those within this many whole percent of the reference price. ${FADE_RULE_LIMITS.bandTicks.min} to ${FADE_RULE_LIMITS.bandTicks.max}; 99, the whole side, by default. Less keeps the tails quoted.`,
      }),
    outPct: z
      .number()
      .int()
      .meta({
        description: `The real depth of a side, within 10 percent of the price, in percent of \`b*\` at which the maker pulls all of that side's quotes; it pulls a quarter more at each quarter of it. ${FADE_RULE_LIMITS.outPct.min} to ${FADE_RULE_LIMITS.outPct.max}; 125 by default.`,
      }),
    inPct: z
      .number()
      .int()
      .meta({
        description: `A side re-quotes a quarter each time its real depth falls below the matching quarter of this percent of \`b*\`: always below \`outPct\`, which is the hysteresis. ${FADE_RULE_LIMITS.inPct.min} to ${FADE_RULE_LIMITS.inPct.max}; 75 by default.`,
      }),
    holdSeconds: z
      .number()
      .int()
      .meta({
        description: `How long the real depth has to have rested next to a level before it fades. ${HOLD_SECONDS.min} to ${HOLD_SECONDS.max}; 43200 (12 hours) by default.`,
      }),
  })
  .meta({
    id: 'BookFadeRule',
    description: 'The numbers of the fade rule an admin can set (specs/market-maker.md 7.1).',
  });

const BookFadeRulePatch = z
  .object({
    bandTicks: z.number().int().min(FADE_RULE_LIMITS.bandTicks.min).max(FADE_RULE_LIMITS.bandTicks.max).optional(),
    outPct: z.number().int().min(FADE_RULE_LIMITS.outPct.min).max(FADE_RULE_LIMITS.outPct.max).optional(),
    inPct: z.number().int().min(FADE_RULE_LIMITS.inPct.min).max(FADE_RULE_LIMITS.inPct.max).optional(),
    holdSeconds: z.number().int().min(HOLD_SECONDS.min).max(HOLD_SECONDS.max).optional(),
  })
  .strict();

export const BookFadeSettingsRequest = z
  .object({
    mode: FadeMode.optional().meta({
      description:
        'auto (the default): the maker’s unfilled levels fade out where real orders give depth, and come back when it goes. off: the kill switch. Nothing fades, and every level that has faded comes back at the state it left, at once.',
    }),
    rule: BookFadeRulePatch.optional().meta({
      description: 'Any of the rule’s numbers; the ones left out stay. `inPct` must end below `outPct`.',
    }),
  })
  .strict()
  .refine((v) => v.mode !== undefined || v.rule !== undefined, { message: 'give a mode or a rule' })
  .meta({ id: 'BookFadeSettingsRequest' });

export const BookFadeMarketRequest = z
  .object({
    mode: FadeMode.nullable().optional().meta({
      description: 'This market’s own mode, which wins over the setting; null goes back to the setting.',
    }),
    rule: BookFadeRulePatch.nullable().optional().meta({
      description:
        'This market’s own numbers (the ones given replace the setting’s for this market); null goes back to the setting’s.',
    }),
  })
  .strict()
  .refine((v) => v.mode !== undefined || v.rule !== undefined, { message: 'give a mode or a rule' })
  .meta({ id: 'BookFadeMarketRequest' });

const BookFadeState = z.enum(['whole', 'faded', 'layered']).meta({
  description:
    'whole: no level has faded. faded: some are out, kept on a shelf with the state they had. layered: a return would have cost too much at the old state, so the maker re-anchored at today’s price in a new layer.',
});

export const BookFadeLayer = z
  .object({
    id: z.number().int(),
    anchorTicks: z
      .number()
      .int()
      .meta({ description: 'The YES price in whole percent the layer was opened at; 50 for the opening book.' }),
    b: z.number().meta({ description: 'The layer’s size parameter, in micro-units.' }),
    positionMicro: Micro.meta({ description: 'The net YES shares the layer has sold (negative: NO).' }),
    posted: z
      .object({ up: z.number().int(), down: z.number().int() })
      .meta({ description: 'Levels posted now: asks (up) and bids (down).' }),
    faded: z.object({ up: z.number().int(), down: z.number().int() }).meta({ description: 'Levels on the shelf.' }),
    reserveMicro: Micro.meta({ description: 'The worst loss of the layer’s posted levels.' }),
  })
  .meta({ id: 'BookFadeLayer' });

export const BookFadePending = z
  .object({
    layer: z.number().int(),
    side: z.enum(['ask', 'bid']),
    lowTicks: z.number(),
    highTicks: z.number(),
    sizeMicro: Micro,
    since: z.number().meta({
      description: 'When the depth for the step that pulls this level was first seen, in milliseconds since the epoch.',
    }),
    dueAt: z
      .number()
      .meta({ description: 'When the level is pulled if the depth is still there: `since` plus the hold.' }),
  })
  .meta({ id: 'BookFadePending', description: 'A level whose fade is waiting out the hold.' });

export const BookFadeLevel = z
  .object({
    layer: z.number().int(),
    side: z.enum(['up', 'down']),
    priceTicks: z.number().meta({ description: 'The YES price in percent at the middle of the level.' }),
    sizeMicro: Micro,
    status: z.enum(['open', 'partial', 'filled', 'faded']),
  })
  .meta({ id: 'BookFadeLevel' });

export const BookFadeEvent = z
  .object({
    seq: z.number().int(),
    at: Timestamp,
    kind: z.enum(['out', 'in', 'reanchor', 'retire', 'restore']).meta({
      description:
        'out: levels faded. in: levels came back. reanchor: a new layer opened at today’s price. retire: levels that could not come back were dropped for good. restore: the kill switch brought everything back.',
    }),
    orderCount: z
      .number()
      .int()
      .meta({ description: 'The market’s order count when it happened: the order whose transaction it was in.' }),
    referenceTicks: z.number().nullable(),
    levels: z.number().int().meta({ description: 'How many levels moved.' }),
    layer: z
      .object({ id: z.number().int(), anchorTicks: z.number().int(), b: z.number(), reserveMicro: Micro })
      .nullable()
      .meta({ description: 'For a re-anchor: the new layer.' }),
    staleCostMicro: Micro.nullable().meta({
      description: 'What the return at the old state would have cost, when it was weighed.',
    }),
    reserveBeforeMicro: Micro,
    reserveAfterMicro: Micro,
  })
  .meta({ id: 'BookFadeEvent' });

export const AdminBookFadeMarket = z
  .object({
    marketId: Id,
    slug: z.string(),
    applies: z.boolean().meta({
      description: 'Whether the market has a book at all. False for an LMSR market, and the rest is then empty.',
    }),
    maker: z.string(),
    status: z.string(),
    mode: FadeMode.meta({ description: 'What is in force: the market’s own mode, else the setting.' }),
    modeSource: z.enum(['setting', 'market']),
    setting: FadeMode,
    override: z
      .object({ mode: FadeMode.nullable(), rule: BookFadeRule.nullable() })
      .meta({ description: 'What an admin set for this market alone.' }),
    rule: BookFadeRule.meta({ description: 'The rule in force.' }),
    state: BookFadeState,
    referenceTicks: z.number().nullable().meta({
      description:
        'The middle of the best bid and ask in percent (real orders and the maker’s), which the band is centred on.',
    }),
    bandLowTicks: z.number().nullable(),
    bandHighTicks: z.number().nullable(),
    depth: z
      .object({
        bStarMicro: z.number().meta({ description: 'The depth the market is meant to have: its `b`.' }),
        realBidBMicro: z.number(),
        realAskBMicro: z.number(),
        realBMicro: z
          .number()
          .meta({ description: '`b_real`: the real depth in the band, as a `b` (the smaller side).' }),
        makerBMicro: z
          .number()
          .meta({ description: '`b_maker = max(0, b* − b_real)`: what the maker still supplies.' }),
      })
      .meta({ description: 'The depths of 7.1, in micro-units.' }),
    money: z
      .object({
        budgetMicro: Micro.meta({ description: 'What the maker may lose in all: its collateral.' }),
        exposureMicro: Micro.meta({ description: 'The loss the maker carries now from what it has sold.' }),
        postedReserveMicro: Micro.meta({ description: 'The reserve its posted levels hold back on top.' }),
        reserveMicro: Micro.meta({
          description: 'The worst loss of everything held and posted: never above the budget.',
        }),
        headroomMicro: Micro.meta({ description: 'The budget less that.' }),
      })
      .meta({ description: 'Exposure plus posted reserve against the budget.' }),
    thresholds: z.object({
      outPct: z.number().int(),
      inPct: z.number().int(),
      holdSeconds: z.number().int(),
      staleCostMaxPct: z.number().int().meta({
        description:
          'A return at the old state is allowed when it costs up to this percent of the free reserve; else the maker re-anchors.',
      }),
      minDepthPct: z.number().int().meta({ description: 'A new layer needs this percent of `b` at least.' }),
      maxLayers: z.number().int(),
    }),
    layers: z.array(BookFadeLayer),
    pending: z.array(BookFadePending),
    levels: z
      .array(BookFadeLevel)
      .meta({ description: 'Every level of every layer, as the book offers it or has faded it.' }),
    events: z.array(BookFadeEvent).meta({ description: 'The last 20, oldest first.' }),
  })
  .meta({ id: 'AdminBookFadeMarket' });

export const AdminBookFadeItem = z
  .object({
    marketId: Id,
    slug: z.string(),
    status: z.string(),
    state: BookFadeState,
    mode: FadeMode,
    modeSource: z.enum(['setting', 'market']),
    layers: z.number().int(),
    fadedLevels: z.number().int(),
    reserveMicro: Micro,
    headroomMicro: Micro,
    events: z.number().int().meta({ description: 'How many fade events the market has had.' }),
  })
  .meta({ id: 'AdminBookFadeItem' });

export const AdminBookFade = z
  .object({
    mode: FadeMode,
    rule: BookFadeRule,
    allowed: z
      .object({
        bandTicks: BpsRange,
        outPct: BpsRange,
        inPct: BpsRange,
        holdSeconds: BpsRange,
      })
      .meta({ description: 'What each number of the rule may be set to.' }),
    items: z
      .array(AdminBookFadeItem)
      .meta({ description: 'Book markets that have faded, the ones with the most events first; at most 200.' }),
  })
  .meta({ id: 'AdminBookFade' });

export const MakerState = z
  .object({
    state: BookFadeState,
    since: TimestampOrNull.meta({ description: 'When the state last changed; null while it never has.' }),
    reason: z.enum(['real_depth', 'reanchored']).nullable().meta({
      description:
        'real_depth: levels are taken back while real orders give the depth. reanchored: a return would have cost too much at the old state, so the maker re-opened at today’s price.',
    }),
  })
  .meta({
    id: 'MakerState',
    description:
      'Whether a book market’s maker offers all its levels. A taken-back level shows on the public book as a level with nothing from the maker.',
  });
