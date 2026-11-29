import type { Metadata } from 'next';
import { ProsePage, ProseSection } from '@/components/Prose';

export const metadata: Metadata = {
  title: 'Common pitfalls · qedmarket',
  description: 'How to check what a market really asks before you trade, and the tricks to look out for.',
  alternates: { canonical: '/pitfalls' },
};

/**
 * Linked from the "untrusted" mark on a problem's description (issue #77):
 * the title and description are anyone's words; only the Lean statement and
 * the verifier decide.
 */
export default function PitfallsPage() {
  return (
    <ProsePage
      title="Common pitfalls"
      intro="A problem's title and description are written by whoever opened it, and nobody checks them. A market resolves on its Lean statement alone, checked by its verifier. Before you trade, make sure you know what that statement says."
    >
      <ProseSection title="Check your understanding">
        <ul className="list-disc space-y-2 pl-5">
          <li>
            <b>Read the full source,</b> not only the theorem shown on the page: the definitions it uses may be in the
            same file, and they may not mean what their names suggest.
          </li>
          <li>
            <b>Check every hypothesis.</b> A statement with a hypothesis that can never hold is trivially true; one that
            quietly excludes the hard cases is easier than the famous problem it is named after.
          </li>
          <li>
            <b>Check the conclusion.</b> A missing quantifier, a wrong type (ℕ instead of ℤ, ℝ instead of ℂ) or a
            different constant changes the question.
          </li>
          <li>
            <b>Check the verifier and its version.</b> The official one carries a tick; another verifier may accept more
            axioms or check less. Its page lists what it is pinned to.
          </li>
          <li>
            <b>Look at the due date and how the market resolves</b> (the Contract link): a market pays YES only for a
            proof accepted for a submission made by its due date.
          </li>
        </ul>
      </ProseSection>
      <ProseSection title="Tricks to look out for">
        <ul className="list-disc space-y-2 pl-5">
          <li>A title that names a famous problem over a statement that is much weaker, or already proved.</li>
          <li>A statement that is false, so the market can only resolve NO, sold as one about to be solved.</li>
          <li>Definitions that shadow Mathlib&apos;s under the same name, or Unicode look-alikes of familiar names.</li>
          <li>Links in the description to sites that ask for your password, a wallet or a download.</li>
          <li>Comments urging you to trade fast: a price that seems too good is often the trap.</li>
        </ul>
        <p className="mt-4">
          If something is misleading, use <b>Report</b> on the problem&apos;s page, and say so in its discussion.
        </p>
      </ProseSection>
    </ProsePage>
  );
}
