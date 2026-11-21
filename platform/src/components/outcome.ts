/**
 * The two outcomes' colours: YES green, NO red, as text, a chosen segment of a
 * `SegmentedControl`, and a primary `Button`'s fill.
 */
export const OUTCOME = {
  yes: {
    text: 'text-up',
    selected: 'data-[state=on]:border-up data-[state=on]:bg-up',
    strong: 'bg-up',
    hex: '#1a7f37',
  },
  no: {
    text: 'text-down',
    selected: 'data-[state=on]:border-down data-[state=on]:bg-down',
    strong: 'bg-down',
    hex: '#b31b1b',
  },
} as const;
