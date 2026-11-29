import { useId } from 'react';

/** Minimal dependency-free sparkline for short client-side histories. */
export function Sparkline({ values, max = 100, className, strokeClass = 'stroke-accent', fillClass = 'fill-accent/10' }: { values: number[]; max?: number; className?: string; strokeClass?: string; fillClass?: string }) {
  const id = useId();
  if (values.length < 2) return <div className={className} />;
  const w = 100;
  const h = 28;
  const step = w / (values.length - 1);
  const points = values.map((v, i) => `${(i * step).toFixed(2)},${(h - (Math.min(v, max) / max) * (h - 2) - 1).toFixed(2)}`);
  return (
    <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className={className} aria-hidden id={id}>
      <polygon points={`0,${h} ${points.join(' ')} ${w},${h}`} className={fillClass} />
      <polyline points={points.join(' ')} fill="none" strokeWidth="1.5" vectorEffect="non-scaling-stroke" strokeLinejoin="round" className={strokeClass} />
    </svg>
  );
}
