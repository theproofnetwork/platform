'use client';

import type { ReactNode } from 'react';
import { Checkbox, Field, Input, NativeSelect } from '@/components/ui';
import type { Field as VerifierField } from '@/lib/contract/parameters';
import type { FieldInput } from '@/lib/submissions';

/**
 * One of a verifier's fields, by its type, as its manifest declares it: on the
 * submit page (a submission's fields, issue #68) and the create page (a
 * challenge's, issue #72).
 */
export function VerifierInput({
  field,
  value,
  onChange,
  disabled,
  hint,
  showRequirement = false,
}: {
  field: VerifierField;
  value: FieldInput | undefined;
  onChange: (v: FieldInput) => void;
  disabled: boolean;
  /** The platform's own words on the field, after the verifier's description. */
  hint?: ReactNode;
  showRequirement?: boolean;
}) {
  const label = (
    <>
      {field.label}
      {field.optional ? ' (optional)' : showRequirement && field.type !== 'boolean' ? ' (required)' : ''}
      {(field.description || hint || field.example !== undefined) && (
        <span className="block text-xs text-faint">
          {field.description}
          {field.description && hint && ' '}
          {hint}
          {field.example !== undefined && (
            <>
              {' '}
              {(hint || field.description) && ' '}Example:{' '}
              {Array.isArray(field.example)
                ? field.example.join(', ')
                : typeof field.example === 'boolean'
                  ? field.example
                    ? 'Yes'
                    : 'No'
                  : field.example}
            </>
          )}
        </span>
      )}
    </>
  );
  switch (field.type) {
    case 'boolean':
      return (
        <div className="mt-2.5">
          <Checkbox checked={value === true} onCheckedChange={onChange} disabled={disabled}>
            {label}
          </Checkbox>
          {showRequirement && !field.optional && <span className="block text-xs text-faint">Unchecked means No.</span>}
        </div>
      );
    case 'choice':
      return (
        <Field label={label}>
          <div>
            <NativeSelect
              value={typeof value === 'string' ? value : ''}
              onChange={(e) => onChange(e.target.value)}
              disabled={disabled}
              required={showRequirement && !field.optional}
            >
              <option value="">{showRequirement ? 'Choose an option' : '—'}</option>
              {field.options.map((o) => (
                <option key={o}>{o}</option>
              ))}
            </NativeSelect>
          </div>
        </Field>
      );
    case 'choices': {
      const chosen = Array.isArray(value) ? value : [];
      return (
        <fieldset className="mt-2.5 text-[13px] text-muted">
          <legend>{label}</legend>
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-ink">
            {field.options.map((o) => (
              <Checkbox
                key={o}
                checked={chosen.includes(o)}
                onCheckedChange={(c) => onChange(c ? [...chosen, o] : chosen.filter((x) => x !== o))}
                disabled={disabled}
              >
                {o}
              </Checkbox>
            ))}
          </div>
        </fieldset>
      );
    }
    default:
      return (
        <Field label={label}>
          <Input
            value={typeof value === 'string' ? value : ''}
            onChange={(e) => onChange(e.target.value)}
            inputMode={field.type === 'integer' ? 'numeric' : undefined}
            maxLength={field.type === 'string' ? field.maxLength : undefined}
            className={field.type === 'string' && field.format !== 'text' ? 'font-mono text-[13px]' : undefined}
            autoComplete="off"
            spellCheck={false}
            required={!field.optional}
            disabled={disabled}
          />
        </Field>
      );
  }
}
