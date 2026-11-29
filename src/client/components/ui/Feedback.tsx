import type { ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, Info, Loader2, XCircle } from 'lucide-react';
import { cn } from '@/lib/cn';
import type { Tone } from '@/lib/labels';
import { Button } from './Button';

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn('animate-pulse rounded-md bg-surface-2', className)} />;
}

export function SkeletonRows({ rows = 4 }: { rows?: number }) {
  return (
    <div className="space-y-3">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-3">
          <Skeleton className="h-8 w-8 rounded-lg" />
          <div className="flex-1 space-y-1.5">
            <Skeleton className="h-3 w-1/3" />
            <Skeleton className="h-2.5 w-1/4" />
          </div>
          <Skeleton className="h-6 w-16" />
        </div>
      ))}
    </div>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cn('h-4 w-4 animate-spin text-muted', className)} aria-label="Loading" />;
}

export function EmptyState({ icon, title, description, action }: { icon: ReactNode; title: string; description?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
      <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl border border-border bg-surface-2 text-muted">{icon}</div>
      <p className="text-sm font-medium">{title}</p>
      {description && <p className="mt-1 max-w-sm text-xs text-muted">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <EmptyState
      icon={<XCircle className="h-5 w-5 text-danger" />}
      title="Could not load data"
      description={message}
      action={onRetry && <Button size="sm" onClick={onRetry}>Try again</Button>}
    />
  );
}

const ALERT_STYLES: Record<Exclude<Tone, 'neutral' | 'accent'>, { cls: string; Icon: typeof Info }> = {
  info: { cls: 'border-info/30 bg-info/5 text-info', Icon: Info },
  success: { cls: 'border-success/30 bg-success/5 text-success', Icon: CheckCircle2 },
  warning: { cls: 'border-warning/30 bg-warning/5 text-warning', Icon: AlertTriangle },
  danger: { cls: 'border-danger/30 bg-danger/5 text-danger', Icon: XCircle },
};

export function Alert({ tone = 'info', title, children, action, className }: { tone?: 'info' | 'success' | 'warning' | 'danger'; title?: ReactNode; children?: ReactNode; action?: ReactNode; className?: string }) {
  const { cls, Icon } = ALERT_STYLES[tone];
  return (
    <div className={cn('flex flex-col gap-3 rounded-lg border px-3.5 py-3 sm:flex-row sm:items-center', cls, className)} role={tone === 'danger' ? 'alert' : 'status'}>
      <div className="flex min-w-0 flex-1 gap-2.5">
        <Icon className="mt-0.5 h-4 w-4 shrink-0" />
        <div className="min-w-0 text-fg">
          {title && <p className="text-sm font-medium">{title}</p>}
          {children && <div className="text-xs text-muted">{children}</div>}
        </div>
      </div>
      {action && <div className="flex shrink-0 gap-2">{action}</div>}
    </div>
  );
}

const METER_TONE = (v: number) => (v >= 90 ? 'bg-danger' : v >= 75 ? 'bg-warning' : 'bg-accent');

export function Meter({ value, className, tone }: { value: number; className?: string; tone?: string }) {
  const clamped = Math.max(0, Math.min(100, value));
  return (
    <div className={cn('h-1.5 w-full overflow-hidden rounded-full bg-surface-2', className)} role="meter" aria-valuenow={clamped} aria-valuemin={0} aria-valuemax={100}>
      <div className={cn('h-full rounded-full transition-[width] duration-500', tone ?? METER_TONE(clamped))} style={{ width: `${clamped}%` }} />
    </div>
  );
}

export function KeyValue({ items, className }: { items: { label: string; value: ReactNode; mono?: boolean }[]; className?: string }) {
  return (
    <dl className={cn('divide-y divide-border', className)}>
      {items.map((it) => (
        <div key={it.label} className="flex items-center justify-between gap-4 py-2.5 first:pt-0 last:pb-0">
          <dt className="shrink-0 text-xs text-muted">{it.label}</dt>
          <dd className={cn('min-w-0 truncate text-right text-sm', it.mono && 'mono')}>{it.value ?? <Unavailable />}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Consistent rendering for values the device cannot provide. Never invent data. */
export function Unavailable({ label = 'Not available' }: { label?: string }) {
  return <span className="text-subtle" title={label}>—</span>;
}

export function PageHeader({ title, description, actions }: { title: string; description?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0">
        <h1 className="text-lg font-semibold tracking-tight">{title}</h1>
        {description && <p className="mt-0.5 text-sm text-muted">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}
