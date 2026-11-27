import { createPath } from './paths';

/**
 * The navbar's tabs for everyone. Create is shown signed out too: its page
 * explains opening a market and asks to sign in (issue #72).
 */
export const NAV_LINKS = [
  { href: '/', label: 'Markets' },
  { href: createPath, label: 'Create' },
] as const;
