import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

/**
 * Uploads an archive made by `executor/bundle.sh` and prints the value of the
 * verification Worker's `NODE_BUNDLE`. Nodes started afterwards use it.
 *
 *   npx tsx --env-file=.env scripts/publish-node-bundle.ts node.tgz
 */
const { R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY } = process.env;
const file = process.argv[2];
if (!file || !R2_ACCOUNT_ID || !R2_BUCKET || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY) {
  throw new Error('usage: publish-node-bundle.ts <file>, with R2_ACCOUNT_ID, R2_BUCKET and the R2 keys set');
}
const body = readFileSync(file);
const sha256 = createHash('sha256').update(body).digest('hex');
const key = `nodes/${sha256}.tgz`;
const s3 = new S3Client({
  region: 'auto',
  endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
});
void s3
  .send(new PutObjectCommand({ Bucket: R2_BUCKET, Key: key, Body: body }))
  .then(() => console.log(`${key}@${sha256}`));
