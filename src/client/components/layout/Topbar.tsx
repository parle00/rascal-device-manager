import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { ChevronDown, Globe, LogOut, Menu, Moon, Settings, Sun, Wifi, WifiOff } from 'lucide-react';
import { useAuth } from '@/auth/AuthProvider';
import { useTheme } from '@/hooks/useTheme';
import { useWifiStatus } from '@/hooks/queries';
import { clientModules } from '@/modules/registry';
import { cn } from '@/lib/cn';

function StatusChips() {
  const { data } = useWifiStatus();
  if (!data) return null;
  const connected = data.state === 'connected';
  const internet = data.internet.status === 'available';
  return (
    <div className="hidden items-center gap-1.5 md:flex">
      <Link to="/wifi" className={cn('flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs', connected ? 'border-border text-muted' : 'border-warning/30 text-warning')}>
        {connected ? <Wifi className="h-3.5 w-3.5 text-success" /> : <WifiOff className="h-3.5 w-3.5" />}
        <span className="max-w-[140px] truncate">{connected ? data.ssid : data.state === 'connecting' ? 'Connecting…' : 'Not connected'}</span>
      </Link>
      <span className={cn('flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs', internet ? 'border-border text-muted' : 'border-border text-subtle')} title="Internet status (independent of the local panel)">
        <Globe className={cn('h-3.5 w-3.5', internet ? 'text-success' : 'text-subtle')} />
        {internet ? 'Online' : 'Offline'}
      </span>
    </div>
  );
}

function UserMenu() {
  const { session, logout } = useAuth();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  const name = session?.user.username ?? '';
  return (
    <div className="relative" ref={ref}>
      <button onClick={() => setOpen((v) => !v)} className="flex items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-surface-2" aria-haspopup="menu" aria-expanded={open}>
        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-accent/15 text-xs font-semibold uppercase text-accent">{name.slice(0, 1)}</span>
        <span className="hidden text-sm sm:inline">{name}</span>
        <ChevronDown className="hidden h-3.5 w-3.5 text-subtle sm:inline" />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full z-40 mt-1.5 w-48 overflow-hidden rounded-lg border border-border bg-surface py-1 shadow-pop">
          <Link role="menuitem" to="/settings" onClick={() => setOpen(false)} className="flex items-center gap-2 px-3 py-2 text-sm text-muted hover:bg-surface-2 hover:text-fg">
            <Settings className="h-4 w-4" /> Account settings
          </Link>
          <button role="menuitem" onClick={() => void logout()} className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-muted hover:bg-surface-2 hover:text-danger">
            <LogOut className="h-4 w-4" /> Sign out
          </button>
        </div>
      )}
    </div>
  );
}

export function Topbar({ onMenu }: { onMenu: () => void }) {
  const { theme, toggle } = useTheme();
  const { pathname } = useLocation();
  const current = clientModules.find((m) => m.path === pathname);

  return (
    <header className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-border bg-bg/85 px-4 backdrop-blur supports-[backdrop-filter]:bg-bg/70 sm:px-6">
      <button onClick={onMenu} className="-ml-1.5 rounded-md p-1.5 text-muted hover:bg-surface-2 hover:text-fg lg:hidden" aria-label="Open navigation">
        <Menu className="h-5 w-5" />
      </button>
      <p className="truncate text-sm font-medium text-muted lg:hidden">{current?.label ?? 'Rascal'}</p>
      <div className="ml-auto flex items-center gap-2">
        <StatusChips />
        <button onClick={toggle} className="rounded-lg p-2 text-muted hover:bg-surface-2 hover:text-fg" aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}>
          {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
        </button>
        <UserMenu />
      </div>
    </header>
  );
}
