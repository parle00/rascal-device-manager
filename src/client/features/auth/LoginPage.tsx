import { useState, type FormEvent } from 'react';
import { Lock, LogIn, Moon, Sun } from 'lucide-react';
import { useAuth } from '@/auth/AuthProvider';
import { useMeta } from '@/hooks/queries';
import { useTheme } from '@/hooks/useTheme';
import { ApiError, errorMessage } from '@/lib/api';
import { Alert, Badge, Button, Input, PasswordInput } from '@/components/ui';
import { BrandMark } from '@/components/layout/Brand';

export function LoginPage() {
  const { login } = useAuth();
  const { data: meta } = useMeta();
  const { theme, toggle } = useTheme();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!username || !password) {
      setError('Enter your username and password.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await login(username.trim(), password);
    } catch (err) {
      setPassword('');
      setError(err instanceof ApiError && err.code === 'INVALID_CREDENTIALS' ? 'Incorrect username or password.' : errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col bg-bg">
      <div className="flex justify-end p-4">
        <button onClick={toggle} className="rounded-lg p-2 text-muted hover:bg-surface-2 hover:text-fg" aria-label="Toggle theme">
          {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
        </button>
      </div>
      <div className="flex flex-1 items-center justify-center px-4 pb-16">
        <div className="w-full max-w-sm">
          <div className="mb-6 flex flex-col items-center text-center">
            <BrandMark className="h-11 w-11" />
            <h1 className="mt-4 text-lg font-semibold">Rascal Device Manager</h1>
            <p className="mt-1 text-sm text-muted">Sign in to manage this device</p>
          </div>

          <form onSubmit={onSubmit} className="card space-y-4 p-5" noValidate>
            {error && <Alert tone="danger" title={error} />}
            <Input label="Username" name="username" autoComplete="username" autoCapitalize="none" autoCorrect="off" value={username} onChange={(e) => setUsername(e.target.value)} autoFocus />
            <PasswordInput label="Password" name="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            <Button type="submit" variant="primary" className="w-full justify-center" loading={submitting} icon={<LogIn className="h-4 w-4" />}>
              Sign in
            </Button>
          </form>

          <div className="mt-5 flex flex-wrap items-center justify-center gap-2 text-xs text-subtle">
            <Lock className="h-3 w-3" />
            <span>Local access only · works without Internet</span>
            {meta?.deviceMode === 'mock' && <Badge tone="warning">Mock Mode</Badge>}
          </div>
        </div>
      </div>
    </div>
  );
}
