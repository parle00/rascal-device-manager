import { useState, type FormEvent } from 'react';
import type { SessionInfoDto } from '@shared/types';
import { useAuth } from '@/auth/AuthProvider';
import { api, ApiError, errorMessage } from '@/lib/api';
import { Button, PasswordInput, useToast } from '@/components/ui';

export const PASSWORD_MIN = 10;

export function passwordStrength(pw: string): { score: 0 | 1 | 2 | 3 | 4; label: string } {
  let score = 0;
  if (pw.length >= PASSWORD_MIN) score++;
  if (pw.length >= 14) score++;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score++;
  if (/\d/.test(pw) && /[^A-Za-z0-9]/.test(pw)) score++;
  const labels = ['Too short', 'Weak', 'Fair', 'Good', 'Strong'];
  return { score: score as 0 | 1 | 2 | 3 | 4, label: labels[score]! };
}

export function ChangePasswordForm({ onDone, submitLabel = 'Change password' }: { onDone?: () => void; submitLabel?: string }) {
  const { updateSession } = useAuth();
  const toast = useToast();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const strength = passwordStrength(next);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const errs: Record<string, string> = {};
    if (!current) errs.currentPassword = 'Required';
    if (next.length < PASSWORD_MIN) errs.newPassword = `At least ${PASSWORD_MIN} characters`;
    if (next !== confirm) errs.confirm = 'Passwords do not match';
    setErrors(errs);
    if (Object.keys(errs).length) return;

    setBusy(true);
    try {
      const info = await api.post<SessionInfoDto>('/auth/change-password', { currentPassword: current, newPassword: next });
      updateSession(info);
      toast.success('Password changed', 'Other sessions have been signed out.');
      setCurrent('');
      setNext('');
      setConfirm('');
      onDone?.();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'VALIDATION_ERROR') setErrors(err.fieldErrors());
      else toast.error('Could not change password', errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const bar = ['bg-danger', 'bg-danger', 'bg-warning', 'bg-success', 'bg-success'][strength.score];
  return (
    <form onSubmit={onSubmit} className="space-y-4" noValidate>
      <PasswordInput label="Current password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} error={errors.currentPassword} />
      <div className="space-y-2">
        <PasswordInput label="New password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} error={errors.newPassword} hint={`At least ${PASSWORD_MIN} characters, with letters and a number or symbol.`} />
        {next && (
          <div className="flex items-center gap-2">
            <div className="flex flex-1 gap-1">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className={`h-1 flex-1 rounded-full ${i <= strength.score ? bar : 'bg-surface-2'}`} />
              ))}
            </div>
            <span className="w-16 text-right text-2xs text-muted">{strength.label}</span>
          </div>
        )}
      </div>
      <PasswordInput label="Confirm new password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} error={errors.confirm} />
      <Button type="submit" variant="primary" loading={busy}>
        {submitLabel}
      </Button>
    </form>
  );
}
