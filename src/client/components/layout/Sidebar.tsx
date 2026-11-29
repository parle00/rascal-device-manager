import { NavLink } from 'react-router';
import { X } from 'lucide-react';
import { cn } from '@/lib/cn';
import { useMeta } from '@/hooks/queries';
import { clientModules, NAV_SECTIONS } from '@/modules/registry';
import { Badge } from '@/components/ui';
import { BrandMark } from './Brand';

export function SidebarContent({ onNavigate, onClose }: { onNavigate?: () => void; onClose?: () => void }) {
  const { data: meta } = useMeta();
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-14 items-center justify-between gap-2.5 px-4">
        <div className="flex items-center gap-2.5">
          <BrandMark />
          <div className="leading-tight">
            <p className="text-sm font-semibold">Rascal</p>
            <p className="text-2xs text-subtle">Device Manager</p>
          </div>
        </div>
        {onClose && (
          <button onClick={onClose} className="rounded-md p-1.5 text-subtle hover:bg-surface-2 hover:text-fg lg:hidden" aria-label="Close navigation">
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      <nav className="flex-1 space-y-5 overflow-y-auto px-3 py-3" aria-label="Main">
        {NAV_SECTIONS.map((section) => (
          <div key={section}>
            <p className="label mb-1.5 px-2">{section}</p>
            <ul className="space-y-0.5">
              {clientModules
                .filter((m) => m.section === section)
                .map((m) => (
                  <li key={m.id}>
                    <NavLink
                      to={m.path}
                      end
                      onClick={onNavigate}
                      className={({ isActive }) =>
                        cn(
                          'flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors',
                          isActive ? 'bg-accent/10 font-medium text-accent' : 'text-muted hover:bg-surface-2 hover:text-fg',
                        )
                      }
                    >
                      <m.icon className="h-4 w-4 shrink-0" />
                      {m.label}
                    </NavLink>
                  </li>
                ))}
            </ul>
          </div>
        ))}
      </nav>

      <div className="border-t border-border px-4 py-3 text-2xs text-subtle">
        <div className="flex items-center justify-between">
          <span>v{meta?.version ?? '—'}</span>
          {meta?.deviceMode === 'mock' ? (
            <Badge tone="warning">Mock Mode</Badge>
          ) : meta ? (
            <Badge tone={meta.systemChangesEnabled ? 'success' : 'neutral'}>{meta.systemChangesEnabled ? 'Linux' : 'Linux · read-only'}</Badge>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function Sidebar() {
  return (
    <aside className="fixed inset-y-0 left-0 z-30 hidden w-60 border-r border-border bg-surface lg:block">
      <SidebarContent />
    </aside>
  );
}

export function MobileNav({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <div className={cn('fixed inset-0 z-40 lg:hidden', open ? 'pointer-events-auto' : 'pointer-events-none')} aria-hidden={!open}>
      <div className={cn('absolute inset-0 bg-black/50 transition-opacity', open ? 'opacity-100' : 'opacity-0')} onClick={onClose} />
      <aside className={cn('absolute inset-y-0 left-0 w-72 max-w-[85vw] border-r border-border bg-surface shadow-pop transition-transform duration-200', open ? 'translate-x-0' : '-translate-x-full')}>
        <SidebarContent onNavigate={onClose} onClose={onClose} />
      </aside>
    </div>
  );
}
