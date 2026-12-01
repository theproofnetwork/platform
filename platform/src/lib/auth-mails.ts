import { renderMail, type RenderedMail } from './mail-html';

/**
 * The account mails: confirmation, sign-in, password and agent codes. Pure,
 * so they can be rendered without a database; `server/better-auth.ts` and
 * `server/agent-codes.ts` send them. Every link is absolute to the app, and
 * the running head links to that link's origin.
 */

const SITE = 'qedmarket';

function mail(url: string, doc: Omit<Parameters<typeof renderMail>[0], 'siteUrl'>): RenderedMail {
  return renderMail({ siteUrl: new URL(url).origin, ...doc });
}

/** Sign-up's mail: a code for the page they are on, and a link. */
export function confirmationMail(code: string, url: string): RenderedMail {
  return mail(url, {
    subject: `${code} is your ${SITE} confirmation code`,
    title: 'Confirm your address',
    blocks: [
      { kind: 'code', label: 'Confirmation code', code, plain: `Your confirmation code is ${code}.` },
      { kind: 'p', text: 'Enter it on the page you signed up on, or open this link:' },
      { kind: 'link', label: 'Confirm my address', url },
      { kind: 'p', text: 'Both work for an hour. If you did not sign up, ignore this.' },
    ],
  });
}

/** Sign-up with an address that already has an account: a sign-in code and link. */
export function existingAccountMail(code: string, url: string): RenderedMail {
  return mail(url, {
    subject: `${code} is your ${SITE} sign-in code`,
    title: 'You already have an account',
    blocks: [
      { kind: 'p', text: `This address already has a ${SITE} account, so we did not make a new one.` },
      { kind: 'code', label: 'Sign-in code', code, plain: `Your sign-in code is ${code}.` },
      { kind: 'p', text: 'Enter it on the page you were on, or open this link to sign in:' },
      { kind: 'link', label: 'Sign in', url },
      {
        kind: 'p',
        text:
          'The code and the link work for an hour, the link once. ' +
          'If you did not ask for this, ignore it; nothing has changed.',
      },
    ],
  });
}

export function magicLinkMail(url: string): RenderedMail {
  return mail(url, {
    subject: `Your ${SITE} sign-in link`,
    title: `Sign in to ${SITE}`,
    blocks: [
      { kind: 'p', text: `Open this link to sign in to ${SITE}. If you have no account yet, it makes one:` },
      { kind: 'link', label: 'Sign in', url },
      {
        kind: 'p',
        text: 'It works once, for an hour. If you did not ask for it, ignore this; nothing has changed.',
      },
    ],
  });
}

/**
 * An admin's invite (issue #276): the address may make an account although
 * its domain isn't on the list, and the account shows `institution`. The
 * link is the sign-up page; nothing is made until the address is confirmed.
 */
export function inviteMail(institution: string, signUpUrl: string): RenderedMail {
  return mail(signUpUrl, {
    subject: `You are invited to ${SITE}`,
    title: `You are invited to ${SITE}`,
    blocks: [
      {
        kind: 'p',
        text: `You are invited to ${SITE}, a prediction market on mathematical statements. Sign up with this address; your account will show ${institution} as your institution:`,
      },
      { kind: 'link', label: 'Sign up', url: signUpUrl },
      {
        kind: 'p',
        text: 'Signing up mails you a code to confirm this address. If you did not expect this, ignore it; nothing is made without that code.',
      },
    ],
  });
}

/** `first`: the account has no password yet (onboarding made it), so it is chosen, not reset. */
export function passwordMail(first: boolean, url: string): RenderedMail {
  if (first) {
    return mail(url, {
      subject: `Choose your ${SITE} password`,
      title: 'Choose a password',
      blocks: [
        {
          kind: 'p',
          text: `You have a ${SITE} account but no password yet. Open this link to choose one and sign in:`,
        },
        { kind: 'link', label: 'Choose a password', url },
        { kind: 'p', text: 'It works once, for an hour. If you did not ask for this, ignore it; nothing has changed.' },
      ],
    });
  }
  return mail(url, {
    subject: `Reset your ${SITE} password`,
    title: 'Reset your password',
    blocks: [
      { kind: 'p', text: 'Someone asked to reset the password for this address. If it was you:' },
      { kind: 'link', label: 'Reset my password', url },
      { kind: 'p', text: 'If not, ignore this.' },
    ],
  });
}

/**
 * A code for the AI agent the person asked to trade for them
 * (`server/agent-codes.ts`). For an address with no account yet, the same
 * code also confirms it and makes the account.
 */
export function agentCodeMail(code: string, siteUrl: string, { newAccount }: { newAccount: boolean }): RenderedMail {
  return mail(siteUrl, {
    subject: `${code} is your ${SITE} agent code`,
    title: newAccount ? 'Your account, through your agent' : 'Sign in your agent',
    blocks: [
      {
        kind: 'p',
        text: newAccount
          ? `Your AI agent asked to make you an account on ${SITE}, a prediction market on mathematical statements, and to trade for you there. If that was you, give it this code:`
          : `Your AI agent asked to sign in to ${SITE} as you. If that was you, give it this code:`,
      },
      { kind: 'code', label: 'Agent code', code, plain: `If that was you, give it this code: ${code}.` },
      {
        kind: 'p',
        text:
          (newAccount ? 'The code also confirms this address and makes your account, with its starting money. ' : '') +
          'It works once, for 30 minutes, and gets the agent an API key that can trade as you. ' +
          (newAccount ? `Sign in to ${SITE} with this address any time to see what it does, and revoke` : 'Revoke') +
          ' the key under API tokens on your account page at any time. If you did not ask for this, ignore it; ' +
          'nothing happens without the code.',
      },
      {
        kind: 'p',
        text: `Your agent will act in your name. By giving it this code you agree to the terms of use (${new URL('/terms', siteUrl)}) and the privacy notice (${new URL('/privacy', siteUrl)}).`,
      },
    ],
  });
}
