'use client';

import { useEffect } from 'react';
import { track } from '@/lib/track';
import { keepTourArm, type TourArm } from '@/lib/tutorial';

/**
 * Keeps the tour arm this visitor was given (`lib/tutorial.ts`, #194), for a year, so they get the same one again;
 * the first time, counts the assignment once (`tour_assigned`, tagged with the arm like every hit).
 */
export function TourArmCookie({ arm }: { arm: TourArm }) {
  useEffect(() => {
    if (keepTourArm(arm, document)) track('tour_assigned');
  }, [arm]);
  return null;
}
