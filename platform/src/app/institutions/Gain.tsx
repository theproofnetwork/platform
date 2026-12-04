import { cn } from '@/components/ui';
import { showsAsZero, signedCompactMoney } from '@/lib/format';

/** A gain: green above zero, red below, with its sign, as the ranking writes them (#355). */
export function Gain({ micro, className }: { micro: bigint; className?: string }) {
  return (
    <span className={cn(showsAsZero(micro) ? '' : micro < 0n ? 'text-down' : 'text-up', className)}>
      {signedCompactMoney(micro)}
    </span>
  );
}
