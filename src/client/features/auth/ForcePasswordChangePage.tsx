import { KeyRound, LogOut } from 'lucide-react';
import { useAuth } from '@/auth/AuthProvider';
import { Alert, Button } from '@/components/ui';
import { BrandMark } from '@/components/layout/Brand';
import { ChangePasswordForm } from '@/features/settings/ChangePasswordForm';

/** First login with the generated/initial password: the user must set their own. */
export function ForcePasswordChangePage() {
  const { logout } = useAuth();
  return (
    <div className="flex min-h-screen items-center justify-center bg-bg px-4 py-10">
      <div className="w-full max-w-md">
        <div className="mb-6 flex items-center gap-3">
          <BrandMark className="h-9 w-9" />
          <div>
            <h1 className="text-base font-semibold">Set a new administrator password</h1>
            <p className="text-sm text-muted">Required before using the device for the first time.</p>
          </div>
        </div>
        <div className="card space-y-4 p-5">
          <Alert tone="warning" title="The initial password must be changed">
            It was generated during installation. Choose a password only you know. Delete the <code className="mono">initial-admin-password.txt</code> file on the device afterwards.
          </Alert>
          <ChangePasswordForm submitLabel="Save and continue" />
        </div>
        <div className="mt-4 flex items-center justify-between text-xs text-subtle">
          <span className="flex items-center gap-1.5"><KeyRound className="h-3 w-3" /> Stored as a salted scrypt hash</span>
          <Button size="sm" variant="ghost" icon={<LogOut className="h-3.5 w-3.5" />} onClick={() => void logout()}>
            Sign out
          </Button>
        </div>
      </div>
    </div>
  );
}
