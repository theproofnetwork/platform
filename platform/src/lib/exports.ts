import { z } from 'zod';
import { SubmissionMethodId } from './contract';
import { AnyValues } from './contract/parameters';

/**
 * Exports their submitters built and uploaded, instead of a repository (issue #33). Rules both sides share.
 *
 * The file is in the format the selected verifier method expects. Its sha256 is
 * what is judged: the upload is tied to it, and a verdict on it is everybody's, as a commit's is.
 */

/**
 * Compressed. The Lean verifier's checks take at most 2 GB decompressed (`unpack`), which zstd makes
 * about a quarter of that; this leaves room, and fits one request to the store, which checks the hash.
 */
export const MAX_EXPORT_BYTES = 1_000_000_000;
/** How long an upload is kept for a submission to use it. The store deletes it after 7 days (`infra/cloudflare`). */
export const EXPORT_FRESH_MS = 3 * 86_400_000;
/** Per account and day (UTC rolling): uploads asked for, and their bytes. */
export const EXPORT_UPLOADS_PER_DAY = 20;
export const EXPORT_BYTES_PER_DAY = 5_000_000_000;

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/, 'a sha256 hex digest');

/**
 * Its name in the store: its account's, then its hash. Per account, so a file counts as uploaded only by
 * whoever sent its bytes: a sha256 is public on every submission's page, the bytes aren't.
 */
export function exportKey(accountId: string, sha256: string, legacy = false): string {
  if (!/^[0-9a-f-]{36}$/.test(accountId)) throw new Error('not an account id');
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('not a sha256');
  return `uploads/exports/${accountId}/${sha256}${legacy ? '.zst' : ''}`;
}

export const UploadRequest = z
  .object({
    sha256: Sha256.meta({ description: 'sha256 of the file, as it will be uploaded.' }),
    bytes: z
      .number()
      .int()
      .min(1)
      .max(MAX_EXPORT_BYTES)
      .meta({ description: `Its size in bytes, at most ${MAX_EXPORT_BYTES.toLocaleString('en')}.` }),
    method: SubmissionMethodId.optional(),
    params: AnyValues.optional(),
    marketId: z.uuid().optional().meta({
      description: 'The market it is for: refused now, before the upload, when its verifier takes no exports.',
    }),
  })
  .strict()
  .refine((upload) => !upload.method || upload.marketId !== undefined, 'a method needs a marketId')
  .meta({ id: 'ExportUploadRequest' });
export type UploadRequest = z.infer<typeof UploadRequest>;

/** Never checked against the export: only shown, as the submitter's word. */
export const ExportSource = z
  .url({ protocol: /^https$/ })
  .max(500)
  .meta({ description: 'Where the source is, in the submitter’s words. Never checked; shown as unverified.' });

/** What a submission of an export names. */
export const ExportLocator = z
  .object({
    export: z.object({ sha256: Sha256 }).strict(),
    source: ExportSource.nullable().optional(),
    params: AnyValues.optional(),
  })
  .strict()
  .meta({ id: 'ExportLocator' });
export type ExportLocator = z.infer<typeof ExportLocator>;
