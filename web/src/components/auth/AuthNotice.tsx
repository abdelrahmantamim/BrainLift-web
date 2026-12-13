import React from 'react';
import { ShieldCheck, X } from 'lucide-react';
import { useAuthStore } from '@/store/authStore';

const PROVIDER_NAMES = { google: 'Google', apple: 'Apple' } as const;

/**
 * One-time message after a sign-in that changed something about the account.
 * Stays until dismissed (it survives a reload within the tab).
 */
export const AuthNotice: React.FC = () => {
  const notice = useAuthStore((state) => state.notice);
  const dismissNotice = useAuthStore((state) => state.dismissNotice);

  if (!notice) return null;

  const provider = notice.provider ? PROVIDER_NAMES[notice.provider] : 'Google or Apple';

  return (
    <div
      role="status"
      data-testid="auth-notice"
      className="fixed inset-x-3 top-3 z-[60] mx-auto flex max-w-xl items-start gap-3 rounded-xl border-2 border-pg-navy bg-pg-surface p-4 shadow-clay-teal"
    >
      <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-pg-teal" aria-hidden="true" />
      <p className="min-w-0 flex-1 font-body text-sm text-pg-text">
        Because you signed in with {provider}, password sign-in for this account was turned off for your
        security. Use &quot;Forgot password&quot; if you want to set a new password.
      </p>
      <button
        type="button"
        onClick={dismissNotice}
        aria-label="Dismiss this message"
        data-testid="auth-notice-dismiss"
        className="shrink-0 rounded-lg p-1 text-pg-text-secondary hover:bg-pg-cream hover:text-pg-text focus:outline-none focus:ring-2 focus:ring-pg-coral"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
};
