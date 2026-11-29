'use client';

import { MAX_COMMENT_LENGTH } from '@/lib/comment-limits';
import { Markdown } from './Markdown';
import { Textarea } from './ui';

/**
 * A comment's text: a textarea, or with `preview` the Markdown as it will be
 * shown. The caller holds `preview` and puts its Edit/Preview toggle beside
 * its own buttons.
 */
export function MarkdownEditor({
  value,
  onChange,
  preview,
  placeholder,
  autoFocus = false,
  label = 'Comment',
  maxLength = MAX_COMMENT_LENGTH,
  mentions,
  you,
}: {
  value: string;
  onChange: (v: string) => void;
  preview: boolean;
  placeholder?: string;
  autoFocus?: boolean;
  label?: string;
  maxLength?: number;
  /** Handles a `@` mention may name, highlighted in the preview as they will be once posted. */
  mentions?: ReadonlySet<string>;
  you?: string | null;
}) {
  return preview ? (
    <div className="min-h-[70px] border border-dashed border-rule bg-card p-2">
      {value.trim() ? (
        <Markdown mentions={mentions} you={you}>
          {value}
        </Markdown>
      ) : (
        <span className="text-muted italic">Nothing to preview.</span>
      )}
    </div>
  ) : (
    <Textarea
      value={value}
      onChange={(e) => onChange(e.target.value)}
      maxLength={maxLength}
      placeholder={placeholder}
      autoFocus={autoFocus}
      aria-label={label}
      className="border-rule"
    />
  );
}

/** What a comment's text may contain, for the line under the editor. */
export const MARKDOWN_HINT = 'Markdown and TeX math ($…$, $$…$$) supported.';
