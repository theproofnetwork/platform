'use client';

import { Check } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { track } from '@/lib/track';
import { Button, cn } from './ui';

/**
 * A prompt for the viewer's AI agent, to copy (styled after potentialpaper's
 * `AgentPromptField`): monospace on a white card with `›` in front, and a Copy
 * bar under it, or with `big` one full-width "Copy the prompt" button instead,
 * where copying is the one thing to do. Clicking the prompt copies it too, and
 * it can be selected by hand where the clipboard refuses. Until `prompt` is
 * there (`''`), the card keeps one line's place and nothing copies.
 */
export function AgentPromptField({
  prompt,
  caption,
  big = false,
  source,
  onCopied,
  copied: copiedBefore,
  className,
}: {
  prompt: string;
  /** A line above it ("Paste into your AI agent:"). */
  caption?: string;
  big?: boolean;
  /** Where it is shown, sent with `agent_prompt_copied`: 'tour' | 'agent_link' | 'account' | 'problem'. */
  source: 'tour' | 'agent_link' | 'account' | 'problem';
  onCopied?: () => void;
  /** A copy the click that showed it already made: shown as copied once it is done; a failed one says nothing. */
  copied?: Promise<boolean>;
  className?: string;
}) {
  const [result, setResult] = useState<'copied' | 'failed' | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  useEffect(() => {
    let live = true;
    void copiedBefore?.then((ok) => {
      if (!live || !ok) return;
      track('agent_prompt_copied', { target: source });
      onCopied?.();
      clearTimeout(timer.current);
      setResult('copied');
      // Longer than a click's: the dialog is still opening.
      timer.current = setTimeout(() => setResult(null), 4000);
    });
    return () => {
      live = false;
    };
    // Once per copy: `onCopied` and `source` don't change it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [copiedBefore]);

  async function copy() {
    if (!prompt) return;
    let ok = true;
    try {
      // Written in the click itself: Safari refuses a write after an `await`.
      await navigator.clipboard.writeText(prompt);
    } catch {
      // Refused, or no clipboard outside a secure context.
      ok = false;
    }
    // Restart on a repeat click instead of stacking timers.
    if (ok) {
      track('agent_prompt_copied', { target: source });
      onCopied?.();
    }
    clearTimeout(timer.current);
    setResult(ok ? 'copied' : 'failed');
    timer.current = setTimeout(() => setResult(null), ok ? 1500 : 4000);
  }

  const copied = result === 'copied';
  return (
    <div className={cn('text-left', className)}>
      {caption && <p className="mb-1.5 font-sans text-xs text-muted">{caption}</p>}
      <div
        className={cn(
          'border bg-card shadow-[0_1px_2px_rgba(0,0,0,0.04)] transition-colors',
          copied ? 'border-up' : 'border-frame hover:border-rule-strong',
        )}
      >
        <button
          type="button"
          onClick={() => void copy()}
          title="Copy"
          className="flex min-h-10 w-full cursor-pointer gap-2 px-3 pt-2.5 pb-2 text-left"
        >
          <span aria-hidden className="font-mono text-[13px] text-accent select-none">
            ›
          </span>
          <code
            aria-label="Prompt for your AI agent"
            className="min-w-0 flex-1 font-mono text-[13px] leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap text-ink select-all"
          >
            {prompt}
          </code>
        </button>
        {!big && (
          <div className="flex items-center justify-end border-t border-rule-soft bg-highlight/60 px-2 py-1">
            {/* The kit's small utility button, as Copy is elsewhere (#78: the panel's own style looked out of place). */}
            <Button
              type="button"
              variant="subtle"
              size="sm"
              disabled={!prompt}
              onClick={() => void copy()}
              className={cn('inline-flex items-center gap-1.5 bg-card text-xs', copied && 'border-up text-up')}
            >
              <svg
                aria-hidden
                viewBox="0 0 16 16"
                className="size-3.5"
                fill="none"
                stroke="currentColor"
                strokeWidth={copied ? 2 : 1.5}
              >
                {copied ? (
                  <path d="M3 8.5l3 3 7-7" />
                ) : (
                  <>
                    <rect x="5.5" y="5.5" width="8" height="8" />
                    <path d="M10.5 5.5v-3h-8v8h3" />
                  </>
                )}
              </svg>
              {copied ? 'Copied' : 'Copy'}
            </Button>
          </div>
        )}
      </div>
      {big && (
        // Enabled while the prompt is made (a click copies nothing yet), so a dialog can focus it on open.
        // Copied: white, framed, with a tick, so it reads as done rather than as the next thing to press.
        <Button
          type="button"
          variant={copied ? 'subtle' : 'primary'}
          className={cn('mt-3', copied && 'inline-flex items-center justify-center gap-1.5 bg-card font-semibold')}
          data-autofocus
          onClick={() => void copy()}
        >
          {copied ? (
            <>
              <Check aria-hidden="true" strokeWidth={2.25} className="size-4 text-up" />
              Prompt copied
            </>
          ) : (
            'Copy the prompt'
          )}
        </Button>
      )}
      {/* The live region: always mounted, so a screen reader announces what the copy did. */}
      <div role="status" className="mt-1.5 font-sans text-xs">
        {copied && big && <span className="text-muted">Paste it into your AI agent.</span>}
        {copied && !big && <span className="sr-only">Copied</span>}
        {result === 'failed' && (
          <span className="text-down">Could not copy it: select the text above and copy it yourself.</span>
        )}
      </div>
    </div>
  );
}
