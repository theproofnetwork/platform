import { submissionMethodsOf, type Manifest } from '@/lib/contract';
import { ApiError } from './api/errors';

export function requireSubmissionMethod(manifest: Manifest, source: 'repository' | 'upload', requested?: string) {
  const available = Object.entries(submissionMethodsOf(manifest)).filter(([, method]) => method.source === source);
  if (source === 'upload' && available.length === 0) {
    throw new ApiError(422, 'exports_not_supported', 'this market’s verifier does not accept uploads');
  }
  if (requested === undefined && available.length > 1) {
    throw new ApiError(422, 'invalid_job', 'choose a submission method for this source');
  }
  const picked = requested === undefined ? available[0] : available.find(([id]) => id === requested);
  if (!picked)
    throw new ApiError(422, 'invalid_job', 'this verifier has no matching submission method for this source');
  const [id, method] = picked;
  return { ...method, storedId: manifest.submissionMethods ? id : null };
}
