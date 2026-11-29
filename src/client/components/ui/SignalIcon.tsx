import { cn } from '@/lib/cn';

/** Four-bar Wi-Fi signal indicator; `level` 0–4 as computed by the server. */
export function SignalIcon({ level, className, muted }: { level: 0 | 1 | 2 | 3 | 4 | null; className?: string; muted?: boolean }) {
  const lvl = level ?? 0;
  const color = muted ? 'fill-subtle' : lvl >= 3 ? 'fill-success' : lvl === 2 ? 'fill-warning' : 'fill-danger';
  const label = level === null ? 'Signal unknown' : `Signal ${lvl} of 4`;
  return (
    <svg viewBox="0 0 20 16" className={cn('h-4 w-5', className)} role="img" aria-label={label}>
      <title>{label}</title>
      {[0, 1, 2, 3].map((i) => (
        <rect key={i} x={i * 5} y={12 - i * 4} width="3.5" height={4 + i * 4} rx="1" className={i < lvl ? color : 'fill-border'} />
      ))}
    </svg>
  );
}
