import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router';
import { ApiError } from '@/lib/api';
import { AuthProvider, useAuth } from '@/auth/AuthProvider';
import { ThemeProvider } from '@/hooks/useTheme';
import { ToastProvider, Spinner } from '@/components/ui';
import { AppLayout } from '@/components/layout/AppLayout';
import { clientModules } from '@/modules/registry';
import { LoginPage } from '@/features/auth/LoginPage';
import { ForcePasswordChangePage } from '@/features/auth/ForcePasswordChangePage';
import { NotFoundPage } from '@/features/NotFoundPage';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Always try: when the phone drops off the device's Wi-Fi the browser may report "offline".
      // Paused queries would freeze the UI silently; failing requests let us show what is going on.
      networkMode: 'always',
      staleTime: 2000,
      refetchOnWindowFocus: true,
      // Don't hammer the device on auth/validation errors; retry transient network failures.
      retry: (count, err) => (err instanceof ApiError && err.status >= 400 && err.status < 500 ? false : count < 2),
    },
    mutations: { retry: false, networkMode: 'always' },
  },
});

function FullScreenLoader() {
  return (
    <div className="flex min-h-screen items-center justify-center">
      <Spinner className="h-6 w-6" />
    </div>
  );
}

function Protected() {
  const { status, session } = useAuth();
  const location = useLocation();
  if (status === 'loading') return <FullScreenLoader />;
  if (status === 'anonymous') return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  if (session?.user.mustChangePassword) return <ForcePasswordChangePage />;
  return <AppLayout />;
}

function PublicOnly() {
  const { status } = useAuth();
  const location = useLocation();
  if (status === 'loading') return <FullScreenLoader />;
  if (status === 'authenticated') {
    const from = (location.state as { from?: string } | null)?.from ?? '/';
    return <Navigate to={from === '/login' ? '/' : from} replace />;
  }
  return <LoginPage />;
}

export function App() {
  return (
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <AuthProvider>
            <BrowserRouter>
              <Routes>
                <Route path="/login" element={<PublicOnly />} />
                <Route element={<Protected />}>
                  {clientModules.map((m) => (
                    <Route key={m.id} path={m.path} element={<m.component />} />
                  ))}
                  <Route path="*" element={<NotFoundPage />} />
                </Route>
              </Routes>
            </BrowserRouter>
          </AuthProvider>
        </ToastProvider>
      </QueryClientProvider>
    </ThemeProvider>
  );
}
