import type { Metadata } from 'next';
import { ProseLink, ProseList, ProsePage, ProseSection } from '@/components/Prose';
import { CONTACT_EMAIL } from '@/lib/contact';
import { DELETION_GRACE_DAYS } from '@/lib/deleted-accounts';

export const metadata: Metadata = {
  title: 'Privacy · qedmarket',
  description: 'What qedmarket stores about you, why, who else handles it, and how to have it changed or removed.',
  alternates: { canonical: '/privacy' },
};

function Mail() {
  return <ProseLink href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</ProseLink>;
}

/**
 * The privacy notice (GDPR Art. 13, and the Swiss FADP). It must stay true to
 * the code: a new cookie, a new mail, a new processor or a new thing made
 * public belongs here too.
 */
export default function PrivacyPage() {
  return (
    <ProsePage
      title="Privacy"
      intro="qedmarket stores what it needs to run accounts and markets, and little else. It sets no advertising or tracking cookies, sells nothing, and counts visits without knowing who made them."
    >
      <ProseSection title="Who is responsible">
        <p>
          Write to <Mail /> with any question about your data, or to use your rights below.
        </p>
      </ProseSection>

      <ProseSection title="Your account">
        <p>When you sign up and use the site, we store:</p>
        <ProseList>
          <li>
            your email address, and the institution its domain belongs to, to sign you in and check that you may take
            part, and to show it on the ranking;
          </li>
          <li>your handle, your display name, and a hash of your password if you set one (never the password);</li>
          <li>
            the handles you had before, if you change yours, and when: never shown, they keep an old handle for you for
            90 days and send links to it to your profile;
          </li>
          <li>
            sign-in sessions (not the network address or browser they came from), and a hash of each API key and agent
            code you make;
          </li>
          <li>
            your balance, your orders and positions, your comments and your up and down votes on comments, the proofs
            you submit and the results of checking them, the problems you follow, and which of the mails below you want;
          </li>
          <li>
            every version of the terms of use you agreed to, when, and how (on which page, or through which agent
            sign-in);
          </li>
          <li>
            if an admin bans your account for malicious activity: when, by whom and why, also after the ban is lifted;
          </li>
          <li>
            if an admin removes one of your comments: when, by whom and why. Its text is kept for that record, but no
            longer shown to anyone.
          </li>
        </ProseList>
        <p>
          The legal basis is the contract you enter by signing up, set out in the{' '}
          <ProseLink href="/terms">terms of use</ProseLink> (GDPR Art. 6(1)(b)). It is kept while your account exists. A
          sign-up whose address is never confirmed is deleted after a week. You can delete your account yourself, on
          your account page; what that does is below.
        </p>
      </ProseSection>

      <ProseSection title="Deleting your account">
        <p>
          Type your handle on your account page to delete your account. It is disabled at once, so that nobody can act
          as it: its sessions and API keys end. If you sign in again within {DELETION_GRACE_DAYS} days, the deletion is
          cancelled. After {DELETION_GRACE_DAYS} days it is deleted: your display name becomes &ldquo;Deleted
          user&rdquo; and your handle <code>deleted-</code> and a few characters; your email address, institution,
          former handles, follows and sign-in (password, sessions, API keys) are erased.
        </p>
        <p>
          What stays: the account itself, without a name, because the markets it took part in depend on it. Its play
          money is not sold or paid out: the cash and open positions stay on it, frozen, and what a market pays it later
          is credited as before. Your comments, proofs, markets and challenges stay public as &ldquo;Deleted
          user&rdquo;, and the trade history of markets stays, as it never showed who traded. The account is off the
          ranking and the search.
        </p>
        <p>
          We also keep a keyed hash of your email address (an HMAC, not the address: it cannot be read back without a
          key that is not in the database). With it, an address that was deleted cannot sign up again, which would
          otherwise be a second starting grant. The basis is our legitimate interest in a fair start for everyone (GDPR
          Art. 6(1)(f)). To have the hash removed, or to ask about anything else, write to <Mail />.
        </p>
      </ProseSection>

      <ProseSection title="What is public">
        <p>
          Comments show your display name, your handle and your current stake in that market. If your account is banned,
          your profile, comments and markets say so, never why. A comment an admin removed no longer shows its text, nor
          why; if others replied to it, it stays in their thread under your name, marked as removed. Your votes show
          only as the score of a comment, which adds up everyone&apos;s: never who voted, nor how. A proof that passes
          shows your handle, its repository and commit, and the result of checking it; until then, and if it fails, only
          you and the admins see it. Every account is on the ranking, with no opting out: it shows your display name,
          your handle, your institution (unless you turn that off on your account page), your net worth and what you
          made in resolved markets, and lists you on your institution&apos;s board while it shows your institution.
          Totals count everyone: your numbers still count in your institution&apos;s totals, and you in how many people
          it has, whether or not you show your institution. The trade history of a market shows prices and sizes, and
          whether an AI agent traded (every trade sent with an API key is an agent&apos;s), not who traded; a comment
          sent with an API key is marked as an agent&apos;s. Your email address is never shown to anyone. What you
          published (comments, proofs, markets and challenges) stays public after your account ends, because
          others&apos; markets and discussions depend on it.
        </p>
        <p>
          Links to GitHub, ORCID, X, Bluesky, Mastodon, LinkedIn or a website that you add on your account page show on
          your profile for everyone, marked as not verified; we do not check them, and you can remove them at any time.
        </p>
      </ProseSection>

      <ProseSection title="Email">
        <p>
          We send the mail the site needs (sign-in links and codes, confirmation codes, password links, and codes for an
          AI agent you ask to sign in, and a notice when an admin bans your account or lifts a ban). Unless you turn
          them off on your account page, we also send mail when someone mentions you, and when a market you hold shares
          in or whose problem you follow resolves; each of those has a link to stop them without signing in. Mail is
          delivered by Resend, which handles your address for that purpose only.
        </p>
      </ProseSection>

      <ProseSection title="Visits, analytics and cookies">
        <ProseList>
          <li>
            <b>Analytics.</b> We count page views and how fast pages load with Umami, run on our own server. It sets no
            cookies and stores no IP address. Page addresses are stripped of anything personal before they are sent.
            When something breaks in your browser, Umami also receives the error message, cleaned the same way.
          </li>
          <li>
            <b>Cloudflare</b> sits in front of the site, protects it from abuse and so sees every visitor&apos;s network
            address. The evidence from checking proofs is stored with Cloudflare R2.
          </li>
          <li>
            <b>Cookies and browser storage</b> are only functional: the sign-in session (and a signed copy of it, with
            your name and email address, that lasts a minute, so pages need not look the session up), a sign-up waiting
            for its confirmation code, and what you typed into a form before signing in (kept in your browser for a day,
            and never sent until you send the form). None of it tracks you elsewhere.
          </li>
        </ProseList>
        <p>
          The basis for this is our legitimate interest in running a secure, working site and knowing how it is used
          (GDPR Art. 6(1)(f)).
        </p>
      </ProseSection>

      <ProseSection title="Your rights">
        <p>
          You may ask for a copy of what we hold about you, have it corrected or deleted (your account page deletes your
          account), restrict or object to its use, and take it with you. Write to <Mail />. You may also complain to a
          data-protection authority: in Switzerland the FDPIC, in the EU the one where you live. More about the site is
          on the <ProseLink href="/about">about page</ProseLink>.
        </p>
      </ProseSection>
    </ProsePage>
  );
}
