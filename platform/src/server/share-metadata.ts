import type { Metadata } from 'next';
import { OG_SIZE } from './og';
import { pageUrl } from './site';

/**
 * The tags that make a pasted link show a preview (#361): Open Graph and X's large card, with the page's own image
 * (`/ranking/image`, `/institutions/image`, `/institutions/<name>/image`), as a problem's page does (#220).
 */
export function shareMetadata(page: {
  title: string;
  /** What the preview says under the title. */
  description: string;
  /** The page's path, with the query that is its state. */
  path: string;
  imagePath: string;
  /** What the image shows, for a screen reader. */
  alt: string;
}): Metadata {
  const image = { url: pageUrl(page.imagePath), ...OG_SIZE, alt: page.alt };
  return {
    title: page.title,
    description: page.description,
    openGraph: {
      type: 'website',
      siteName: 'qedmarket',
      url: pageUrl(page.path),
      title: page.title,
      description: page.description,
      images: [image],
    },
    twitter: { card: 'summary_large_image', title: page.title, description: page.description, images: [image] },
  };
}
