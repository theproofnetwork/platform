import type { Metadata } from 'next';
import { ProseLink, ProseList, ProsePage, ProseSection } from '@/components/Prose';
import { CONTACT_EMAIL } from '@/lib/contact';
import { CURRENCY, money } from '@/lib/format';
import { TERMS_EFFECTIVE, TERMS_VERSION } from '@/lib/terms';
import { startingBalanceMicro } from '@/server/accounts';

export const metadata: Metadata = {
  title: 'Terms of use · qedmarket',
  description:
    'The rules for using qedmarket: accounts and agents, play money and the compute wallet, markets and verdicts, what is not allowed, and how moderation works.',
  alternates: { canonical: '/terms' },
};

function Mail() {
  return <ProseLink href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</ProseLink>;
}

/** A gap a person must fill in before launch, in square brackets and marked so nobody misses it. */
function ToFill({ children }: { children: React.ReactNode }) {
  return <mark className="bg-highlight px-0.5 font-semibold text-ink">[{children}]</mark>;
}

/**
 * The terms of use (issue #103), not yet checked by a lawyer. Like
 * `/privacy`, it must stay true to the code: a new way to lose or move money,
 * a new restriction, a new kind of public content belongs here too, and a
 * change in substance gets a new `TERMS_VERSION` (`lib/terms.ts`), which asks
 * everyone to agree again.
 */
export default function TermsPage() {
  return (
    <ProsePage title="Terms of use">
      <p className="mt-2 text-center font-sans text-sm text-muted">
        Version <span data-terms-version>{TERMS_VERSION}</span> · in effect from {TERMS_EFFECTIVE}
      </p>

      <p className="mt-6 leading-relaxed">
        These terms are the agreement between you and us when you use qedmarket, the website and its{' '}
        <ProseLink href="/docs">API</ProseLink>. You agree to them when you make an account (by confirming your address,
        or with a sign-in link) and when you let an agent act for you (by approving its link, or by giving it a code we
        mailed you); each of those pages and mails says so. We keep a record of every version you agreed to, and how.
        What we store about you, and why, is in the <ProseLink href="/privacy">privacy notice</ProseLink>.
      </p>

      <ProseSection title="Who runs qedmarket">
        <p>
          qedmarket is run by <ToFill>operator: legal name, to be filled in</ToFill>,{' '}
          <ToFill>address: to be filled in</ToFill> (&ldquo;we&rdquo;, &ldquo;us&rdquo;). Write to <Mail /> about
          anything in these terms. The same address is our point of contact for users and for authorities under the EU
          Digital Services Act. Write in English.
        </p>
        <p>
          qedmarket has not launched yet. It is a service in development, offered free of charge: things change, break
          and get fixed, and data may be reset.
        </p>
      </ProseSection>

      <ProseSection title="Your account">
        <ProseList>
          <li>
            You sign up with your own email address at an approved university or research institution. An account is for
            one person, and each person may have one account.
          </li>
          <li>
            Your account is personal. Don&apos;t share it, sell it or hand it over to someone else. Keep your password,
            your sign-in links and your API keys to yourself.
          </li>
          <li>
            You may let AI agents and other programs act for you, with an API key or an agent sign-in from your account.
            What they do with your key is done in your name: you are responsible for your agents and your keys as if you
            had acted yourself. If a key is lost or misused, revoke it on your account page at once.
          </li>
          <li>
            Agents agree to these terms through you, not on their own: your agreement covers what your agents do. If
            these terms change, your agents&apos; keys keep working until you have agreed to the new version.
          </li>
          <li>The name and handle you choose must not pretend to be someone else or break the rules below.</li>
        </ProseList>
      </ProseSection>

      <ProseSection title={`Play money (${CURRENCY})`}>
        <p>
          Markets on qedmarket are traded with play money, shown as {CURRENCY}. Every new account gets a starting grant,
          today {money(startingBalanceMicro(), 0)}.
        </p>
        <ProseList>
          <li>
            <b>Play money has no cash value.</b> It can&apos;t be bought, paid out, withdrawn or exchanged for real
            money or anything else through qedmarket, and we never pay real money for it.
          </li>
          <li>
            Don&apos;t buy or sell play money, positions or accounts for real money or anything else of value, on
            qedmarket or anywhere else.
          </li>
          <li>
            You can lose play money by trading. We may correct a balance or a position that came from a bug, from a
            mistake of ours, or from a breach of these terms.
          </li>
          <li>
            If play money ever gains a cash value or can be withdrawn, that will be under new terms, which you will be
            asked to agree to first.
          </li>
        </ProseList>
      </ProseSection>

      <ProseSection title="The compute wallet (real money)">
        <p>
          Checking a proof or a challenge runs on machines that cost us money. Your compute wallet pays for that time,
          in US dollars. It is kept apart from play money: one never buys the other.
        </p>
        <ProseList>
          <li>
            Today it holds only a free allowance, which refills over time (now $1.00 every 30 days). The free allowance
            is not money you own: it can&apos;t be paid out or moved, and it ends with your account.
          </li>
          <li>
            You can&apos;t pay money into the wallet yet. Once you can, what you pay in is your money: it is used only
            for compute you start, at the prices shown at that time, and{' '}
            <b>any of it you haven&apos;t used is refunded to you when your account ends</b>, for whatever reason it
            ends.
          </li>
        </ProseList>
      </ProseSection>

      <ProseSection title="Markets and verdicts">
        <ProseList>
          <li>
            A market asks whether a formal statement will be proved by its due date. It is settled by its{' '}
            <b>verifier</b>: a program, named on the market, that checks the proofs submitted. A proof submitted in time
            that the verifier accepts settles the market YES; otherwise it settles NO. The verdict is the
            verifier&apos;s, not ours or anyone else&apos;s judgment.
          </li>
          <li>
            We try hard to run good verifiers, but we can&apos;t promise that a verifier, the software it uses or a
            formal statement is free of mistakes, or that a formal statement says exactly what its description says in
            words. Read the formal statement before you trade.
          </li>
          <li>
            We can block a verifier, so that no new markets use it. We will also be able to pause a market (no trades,
            submissions or settlement while it is paused) and to void it (end it without an outcome), for example when
            its verifier turns out to be wrong or the market breaks these terms. How a voided market&apos;s traders are
            refunded will be set out here when that exists.
          </li>
          <li>
            Prices come from an automated market maker and move with every trade. Nothing on qedmarket is advice, and a
            price is not a promise that anything will happen.
          </li>
        </ProseList>
      </ProseSection>

      <ProseSection title="What you publish">
        <ProseList>
          <li>
            <b>Submissions are public at once:</b> the repository, the commit, your handle, and the result of checking
            it with its evidence (logs included). So are the challenges and markets you create, and your comments, with
            your name, your handle and your stake in that market. Only submit what you are allowed to publish, and never
            secrets.
          </li>
          <li>
            What you publish stays yours. You allow us to store it, copy it, run it through verifiers and show it to
            everyone, as far as running qedmarket needs, free of charge and worldwide. Because other people&apos;s
            trades and discussions depend on them, your submissions and their verdicts, the markets and challenges you
            made, and your comments stay public, also after your account ends.
          </li>
        </ProseList>
      </ProseSection>

      <ProseSection title="What is not allowed">
        <ProseList>
          <li>Anything illegal, and content that is illegal or infringes someone else&apos;s rights.</li>
          <li>
            Harassing, threatening or insulting people, pretending to be someone else, or publishing someone&apos;s
            private information.
          </li>
          <li>Spam: advertising, repeated or mass-produced comments, markets or challenges with no real purpose.</li>
          <li>
            Manipulation: trading back and forth, alone or with others, to fake activity or prices (wash trading), using
            more than one account (for example to collect the starting grant again), or using a bug for gain instead of
            reporting it.
          </li>
          <li>
            Misleading or malicious markets and challenges: a description meant to make traders believe the formal
            statement says something it doesn&apos;t, or a challenge or submission made to break or trick a verifier.
          </li>
          <li>
            Attacking qedmarket or its users: trying to get out of the sandboxes that check proofs, using the
            verification machines for anything but checking (such as mining, or attacking others from them), getting
            into other people&apos;s accounts, overloading the service, or getting around its rate limits, its
            institutional sign-up or a restriction on your account.
          </li>
        </ProseList>
        <p>
          If you find a security hole, tell us at <Mail /> and don&apos;t use it.
        </p>
      </ProseSection>

      <ProseSection title="Moderation">
        <p>
          If you break these terms or the law, we may, depending on how serious it is and whether it happened before:
        </p>
        <ProseList>
          <li>remove or hide what you published;</li>
          <li>restrict your account, so that you can still sign in and read but can&apos;t trade, post or submit;</li>
          <li>suspend your account for a time, or revoke your API keys;</li>
          <li>end your account (see &ldquo;Ending your account&rdquo;).</li>
        </ProseList>
        <p>How we do it:</p>
        <ProseList>
          <li>
            <b>A warning first</b>, where that is reasonable, and a chance to answer before we restrict, suspend or end
            an account for good. We skip it only in urgent cases: illegal content, an attack in progress, or harm to
            other people&apos;s accounts or markets that can&apos;t wait.
          </li>
          <li>
            <b>A notice with the reasons.</b> When we take a measure we tell you by email, at the latest when it takes
            effect: what we did and for how long, the facts it is based on, which rule of these terms or which law it is
            based on, whether it was decided or detected automatically, and how to object.
          </li>
          <li>
            <b>Objecting.</b> You can object within six months by writing to <Mail />. A person, not a program, looks at
            it again, and tells you the result and why. If the measure wasn&apos;t justified, we undo it. You can also
            go to court.
          </li>
          <li>
            While an account is restricted or suspended, its play money and positions stay as they are, and its markets
            go on trading and settling as usual.
          </li>
        </ProseList>
        <p>
          <b>Reporting content.</b> Anyone can tell us about content they think is illegal or breaks these terms: write
          to <Mail /> with the link, why you think so, and your name and email address. We look at every report and tell
          you what we decided.
        </p>
      </ProseSection>

      <ProseSection title="Changes to these terms">
        <p>
          When we change these terms in substance, the new version gets a new version and date at the top of this page.
          The next time you are signed in on the website, we show you that the terms have changed and ask you to agree.
          A new version never applies to what happened before it.
        </p>
        <p>
          Until you agree, the version you agreed to last still applies to you, and your API keys keep working. If you
          don&apos;t want to agree, you can end your account. If keeping the old version for you is not reasonable for
          us, we may end your account with notice, as below.
        </p>
      </ProseSection>

      <ProseSection title="Availability and liability">
        <ProseList>
          <li>
            qedmarket is offered as it is, before launch. It may be unavailable, slow or wrong at times, and we may
            change features, reset data or stop the service. Keep your own copies of your proofs. Where we can, we tell
            you about big changes in advance.
          </li>
          <li>
            We are not liable for play money lost, since it has no value, nor for losses from a verdict, a price or the
            service being unavailable, except as follows.
          </li>
          <li>
            Nothing in these terms limits our liability for intent or gross negligence, for injury to life, body or
            health, or where the law doesn&apos;t allow it to be limited. Real money in your compute wallet is always
            refunded as described above.
          </li>
          <li>
            You are liable for damage you cause by breaking these terms, for example by attacking the verification
            machines.
          </li>
        </ProseList>
      </ProseSection>

      <ProseSection title="Ending your account">
        <ProseList>
          <li>
            <b>You</b> can end your account at any time by writing to <Mail /> from the address you signed up with.
          </li>
          <li>
            <b>We</b> can end it with <ToFill>notice period: to be decided</ToFill> notice by email, or at once for a
            serious breach of these terms, after the steps under &ldquo;Moderation&rdquo;.
          </li>
          <li>
            When an account ends, its sign-ins and API keys stop working. Its play money and positions have no value and
            are not paid out. Unused real money in its compute wallet is refunded. Your submissions, markets, challenges
            and comments stay public, as described under &ldquo;What you publish&rdquo;.
          </li>
        </ProseList>
      </ProseSection>

      <ProseSection title="Law and courts">
        <p>
          These terms are governed by Swiss law. qedmarket is open to people anywhere: if you use it as a consumer, you
          also keep the protection of the mandatory law of the country where you live. Courts:{' '}
          <ToFill>place of jurisdiction: to be filled in</ToFill>. If a part of these terms is invalid, the rest still
          applies.
        </p>
      </ProseSection>
    </ProsePage>
  );
}
