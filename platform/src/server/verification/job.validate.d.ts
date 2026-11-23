import type { ErrorObject } from 'ajv';
import type { Job } from '@/lib/locators';

declare function validate(input: unknown): input is Job;
declare namespace validate {
  let errors: ErrorObject[] | null | undefined;
}
export default validate;
