import { useState } from 'react';
import { Outlet } from 'react-router';
import { MobileNav, Sidebar } from './Sidebar';
import { Topbar } from './Topbar';
import { ConnectionLostBanner, PendingApChangeBanner } from './GlobalBanners';
import { OperationTrackerProvider } from '@/features/operations/OperationTracker';
import { OperationStatusPanel } from '@/features/operations/OperationStatusPanel';

export function AppLayout() {
  const [navOpen, setNavOpen] = useState(false);
  return (
    <OperationTrackerProvider>
    <div className="min-h-screen">
      <Sidebar />
      <MobileNav open={navOpen} onClose={() => setNavOpen(false)} />
      <div className="lg:pl-60">
        <Topbar onMenu={() => setNavOpen(true)} />
        <ConnectionLostBanner />
        <PendingApChangeBanner />
        <main className="mx-auto w-full max-w-7xl px-4 py-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-6 sm:py-6">
          <Outlet />
        </main>
      </div>
      <OperationStatusPanel />
    </div>
    </OperationTrackerProvider>
  );
}
