'use client';

import { Toolbar } from 'radix-ui';
import { useRef, type KeyboardEvent, type MouseEvent } from 'react';
import { flushSync } from 'react-dom';
import { MAX_COMMENT_LENGTH } from '@/lib/comment-limits';
import { applyFormat, formatForKey, type Edit, type Format } from '@/lib/markdown-wrap';
import { Markdown } from './Markdown';
import { Button, Textarea, Tip } from './ui';

/**
 * The toolbar's buttons, in the order shown (issue #226). Each says what it is in words to a screen reader
 * (`label`) and in a tooltip (`tip`); the math buttons name TeX there, which is how a reader finds that maths works.
 * `key` is the shortcut with Ctrl (Cmd on a Mac).
 */
const BUTTONS: { format: Format; label: string; glyph: string; tip: string; key?: string; className?: string }[] = [
  { format: 'bold', label: 'Bold', glyph: 'B', tip: 'Bold', key: 'B', className: 'font-bold' },
  { format: 'italic', label: 'Italic', glyph: 'I', tip: 'Italic', key: 'I', className: 'font-serif italic' },
  { format: 'code', label: 'Code', glyph: '</>', tip: 'Code', className: 'font-mono text-xs' },
  { format: 'link', label: 'Link', glyph: 'Link', tip: 'Link', key: 'K' },
  { format: 'quote', label: 'Quote', glyph: '“', tip: 'Quote', className: 'font-serif text-lg' },
  { format: 'bullets', label: 'Bulleted list', glyph: '•', tip: 'Bulleted list' },
  { format: 'numbers', label: 'Numbered list', glyph: '1.', tip: 'Numbered list' },
  { format: 'math', label: 'Inline math (TeX)', glyph: 'x²', tip: 'Inline math, TeX: $x^2$' },
  { format: 'display-math', label: 'Display math (TeX)', glyph: '∑', tip: 'Display math, TeX: $$ … $$' },
];

/** On an Apple device the shortcut is Cmd, and Ctrl keeps its own meaning in a text field (Ctrl+B back, Ctrl+K kill). */
function isApple(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent);
}

/**
 * Put `edit` in the text box so that the browser's undo (Ctrl+Z) still takes it back, and what was typed before it
 * stays undoable: `execCommand('insertText')` over the span that differs is an edit the browser knows, a plain
 * `el.value = …` is not (it empties the undo history). Where the browser cannot do that, the value is set instead.
 */
function put(el: HTMLTextAreaElement, edit: Edit, onChange: (v: string) => void) {
  const old = el.value;
  let head = 0;
  while (head < old.length && head < edit.text.length && old[head] === edit.text[head]) head++;
  let tail = 0;
  while (
    tail < old.length - head &&
    tail < edit.text.length - head &&
    old[old.length - 1 - tail] === edit.text[edit.text.length - 1 - tail]
  )
    tail++;
  el.focus();
  el.setSelectionRange(head, old.length - tail);
  const inserted = edit.text.slice(head, edit.text.length - tail);
  const done = inserted ? document.execCommand('insertText', false, inserted) : document.execCommand('delete');
  if (!done || el.value !== edit.text) {
    // The browser would not, or not exactly: the value is set through the parent, and shown before the caret is put.
    flushSync(() => onChange(edit.text));
  }
  el.setSelectionRange(edit.start, edit.end);
}

/**
 * A comment's text: a textarea under a toolbar of Markdown and TeX buttons (issue #226), or with `preview` the
 * Markdown as it will be shown. The Edit/Preview toggle is on the toolbar's row; the caller holds `preview`, since
 * it resets it after posting.
 *
 * The buttons work on the textarea's selection (`lib/markdown-wrap.ts`) and leave it focused with the caret where
 * the next keystroke goes. They are one tab stop, with the arrow keys between them (Radix `Toolbar`), so the
 * keyboard reaches the text box without ten Tabs. Ctrl/Cmd+B, I and K do bold, italic and link from the text box.
 */
export function MarkdownEditor({
  value,
  onChange,
  preview,
  onPreviewChange,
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
  onPreviewChange: (preview: boolean) => void;
  placeholder?: string;
  autoFocus?: boolean;
  label?: string;
  maxLength?: number;
  /** Handles a `@` mention may name, highlighted in the preview as they will be once posted. */
  mentions?: ReadonlySet<string>;
  you?: string | null;
}) {
  const field = useRef<HTMLTextAreaElement>(null);

  function format(f: Format) {
    const el = field.current;
    if (!el) return;
    const edit = applyFormat(f, el.value, el.selectionStart, el.selectionEnd);
    // Past the limit the browser would cut it short, in the middle of a marker: it is not done at all.
    if (edit.text.length <= maxLength) put(el, edit, onChange);
    else el.focus();
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // Not Ctrl+Alt (AltGr on some keyboards), not Shift, and not while an IME is composing.
    if (e.altKey || e.shiftKey || e.nativeEvent.isComposing) return;
    if (!(isApple() ? e.metaKey : e.ctrlKey || e.metaKey)) return;
    const f = formatForKey(e.key);
    if (!f) return;
    e.preventDefault();
    format(f);
  }

  // A click on a button would move the focus off the text box, and a phone's keyboard with it.
  const keepFocus = (e: MouseEvent) => e.preventDefault();

  return (
    <div>
      <Toolbar.Root aria-label="Formatting" className="mb-1 flex flex-wrap items-center gap-x-0.5 gap-y-1">
        {BUTTONS.map((b) => (
          <Tip key={b.format} content={b.key ? `${b.tip} (${isApple() ? '⌘' : 'Ctrl+'}${b.key})` : b.tip}>
            <Toolbar.Button asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={b.label}
                aria-keyshortcuts={b.key ? `Control+${b.key} Meta+${b.key}` : undefined}
                disabled={preview}
                onMouseDown={keepFocus}
                onClick={() => format(b.format)}
                className={`min-w-8 px-1.5 hover:bg-highlight ${b.className ?? ''}`}
              >
                {b.glyph}
              </Button>
            </Toolbar.Button>
          </Tip>
        ))}
        <Toolbar.Button asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="ml-auto"
            // Nothing to preview until something is written.
            disabled={!preview && value.trim() === ''}
            onClick={() => onPreviewChange(!preview)}
          >
            {preview ? 'Edit' : 'Preview'}
          </Button>
        </Toolbar.Button>
      </Toolbar.Root>
      {preview ? (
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
          ref={field}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKeyDown}
          maxLength={maxLength}
          placeholder={placeholder}
          autoFocus={autoFocus}
          aria-label={label}
          className="border-rule"
        />
      )}
    </div>
  );
}
