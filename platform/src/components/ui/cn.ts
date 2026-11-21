import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/**
 * Joins class lists, and on a conflict the later class wins (`tailwind-merge`):
 * `cn('bg-ink p-2', 'bg-up')` is `p-2 bg-up`. Every component here passes its
 * caller's `className` through this last, so a caller can override any part of
 * the look without the stylesheet-order surprises plain concatenation has.
 */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
