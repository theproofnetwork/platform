/**
 * The pure parts of sharing (#383): each service's address, the text that is posted and copied, and what a phone
 * adds. No React, so the dialog and its tests ask the same functions.
 */

export type ShareService = 'x' | 'linkedin' | 'bluesky' | 'whatsapp';

/** The services every screen offers, in order. */
export const SOCIAL_SERVICES: ShareService[] = ['x', 'linkedin', 'bluesky'];

/**
 * The post, as a person reads it before sending: the text, then the link. It is what is copied (the first-trade
 * screen), and what Bluesky and WhatsApp are given; X is given the same two parts apart and writes them in this
 * order. The dialogs show this very string, so the preview is the text that goes.
 */
export function postText(text: string, url: string): string {
  return `${text} ${url}`;
}

/**
 * Each service's share page, prefilled with `text` and `url` (LinkedIn takes only the URL and shows its preview).
 * Only services with such a page are here: one that would need the person to paste the link is the copy field.
 * WhatsApp's `wa.me` link opens the app on a phone and WhatsApp Web elsewhere, with the post as the message.
 */
export function shareHref(service: ShareService, text: string, url: string): string {
  const q = encodeURIComponent;
  switch (service) {
    case 'x':
      return `https://x.com/intent/post?text=${q(text)}&url=${q(url)}`;
    case 'linkedin':
      return `https://www.linkedin.com/sharing/share-offsite/?url=${q(url)}`;
    case 'bluesky':
      return `https://bsky.app/intent/compose?text=${q(postText(text, url))}`;
    case 'whatsapp':
      return `https://wa.me/?text=${q(postText(text, url))}`;
  }
}

/**
 * What a screen offers besides the services every one has: on a phone (a touch screen is the main pointer),
 * WhatsApp, and the system share sheet where the browser has one (`navigator.share`). On a computer neither:
 * WhatsApp is a phone's app, and the sheet there is a poor stand-in for the buttons.
 */
export function sharePlan(d: { phone: boolean; canShare: boolean }): { whatsapp: boolean; system: boolean } {
  return { whatsapp: d.phone, system: d.phone && d.canShare };
}

export type SharePlan = ReturnType<typeof sharePlan>;

/**
 * What to hand `navigator.share`. With the picture (a `File`), the link goes inside the text: some apps drop `url`
 * when there is a file, and the post would lose its link.
 */
export function systemShareData(d: { title: string; text: string; url: string; file?: File | null }): ShareData {
  return d.file
    ? { title: d.title, text: postText(d.text, d.url), files: [d.file] }
    : { title: d.title, text: d.text, url: d.url };
}
