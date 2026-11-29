import { KeyRound, Monitor, Moon, ShieldCheck, Sun, UserRound } from 'lucide-react';
import { useAuth } from '@/auth/AuthProvider';
import { useMeta } from '@/hooks/queries';
import { useTheme } from '@/hooks/useTheme';
import { cn } from '@/lib/cn';
import { formatDateTime, formatDuration } from '@/lib/format';
import { Card, CardBody, CardHeader, KeyValue, PageHeader } from '@/components/ui';
import { ChangePasswordForm } from './ChangePasswordForm';

export function SettingsPage() {
  const { session } = useAuth();
  const { theme, setTheme } = useTheme();
  const { data: meta } = useMeta();
  const user = session?.user;

  return (
    <>
      <PageHeader title="Settings" description="Account, security and appearance." />
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-1">
          <Card>
            <CardHeader icon={<UserRound className="h-4 w-4" />} title="Account" />
            <CardBody>
              <KeyValue
                items={[
                  { label: 'Username', value: user?.username },
                  { label: 'Last sign-in', value: formatDateTime(user?.lastLoginAt) },
                  { label: 'Password changed', value: user?.passwordChangedAt ? formatDateTime(user.passwordChangedAt) : 'Never' },
                  { label: 'Session expires', value: formatDateTime(session?.expiresAt) },
                  { label: 'Idle timeout', value: session ? formatDuration(session.idleTimeoutSeconds) : null },
                ]}
              />
            </CardBody>
          </Card>

          <Card>
            <CardHeader icon={<Monitor className="h-4 w-4" />} title="Appearance" />
            <CardBody>
              <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Theme">
                {(['dark', 'light'] as const).map((t) => (
                  <button
                    key={t}
                    role="radio"
                    aria-checked={theme === t}
                    onClick={() => setTheme(t)}
                    className={cn('flex items-center justify-center gap-2 rounded-lg border px-3 py-2.5 text-sm transition-colors', theme === t ? 'border-accent bg-accent/10 text-accent' : 'border-border text-muted hover:bg-surface-2')}
                  >
                    {t === 'dark' ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
                    {t === 'dark' ? 'Dark' : 'Light'}
                  </button>
                ))}
              </div>
            </CardBody>
          </Card>

          <Card>
            <CardHeader icon={<ShieldCheck className="h-4 w-4" />} title="About" />
            <CardBody>
              <KeyValue
                items={[
                  { label: 'Application', value: meta?.name },
                  { label: 'Version', value: meta ? `v${meta.version}` : null },
                  { label: 'Device mode', value: meta?.deviceMode === 'mock' ? 'Mock (simulated)' : meta ? 'Linux' : null },
                  { label: 'System changes', value: meta ? (meta.systemChangesEnabled ? 'Enabled' : 'Disabled (read-only)') : null },
                  { label: 'Internet required', value: 'No — fully offline' },
                ]}
              />
            </CardBody>
          </Card>
        </div>

        <Card className="lg:col-span-2">
          <CardHeader icon={<KeyRound className="h-4 w-4" />} title="Change password" description="Changing the password signs out all other sessions." />
          <CardBody className="max-w-md">
            <ChangePasswordForm />
          </CardBody>
        </Card>
      </div>
    </>
  );
}
