import React, { useEffect, useState } from 'react';
import { authService } from '@/services/auth.service';
import type { OAuthProvider, OAuthProviders } from '@/services/auth.service';
import { externalNavigation, rememberIntendedPath, resolveNextPath } from '@/lib/authNavigation';
import { OAUTH_PROVIDER_KEY } from '@/config/constants';

interface OAuthButtonsProps {
  /** The page to open after sign-in (the page the visitor originally asked for). */
  next?: string | null;
}

const GoogleLogo: React.FC = () => (
  <svg className="h-5 w-5 shrink-0" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path
      fill="#4285F4"
      d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
    />
    <path
      fill="#34A853"
      d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
    />
    <path
      fill="#FBBC05"
      d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
    />
    <path
      fill="#EA4335"
      d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
    />
  </svg>
);

const AppleLogo: React.FC = () => (
  <svg className="h-5 w-5 shrink-0" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M17.05 20.28c-.98.95-2.05.88-3.08.42-1.09-.46-2.09-.48-3.24 0-1.44.62-2.2.44-3.06-.42C2.79 15.25 3.51 7.59 9.05 7.31c1.35.07 2.29.74 3.08.8 1.18-.24 2.31-.9 3.57-.84 1.51.06 2.65.63 3.43 1.64-3.15 1.88-2.41 6.03.58 7.19-.39 1.01-.88 2.01-1.66 3.18zM12.03 7.25c-.15-2.23 1.66-4.07 3.74-4.25.29 2.58-2.34 4.53-3.74 4.25z" />
  </svg>
);

const BUTTON_BASE =
  'flex w-full min-h-[44px] items-center justify-center gap-3 rounded-lg px-4 py-2.5 text-[15px] font-medium ' +
  'transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-pg-coral focus-visible:ring-offset-2';

/**
 * "Continue with Google / Apple", for the providers the server has switched
 * on. Renders nothing while that is unknown or when none is available, so a
 * failed lookup never shows an error or a dead button.
 */
export const OAuthButtons: React.FC<OAuthButtonsProps> = ({ next }) => {
  const [providers, setProviders] = useState<OAuthProviders | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      void authService.getProviders().then((result) => {
        if (!cancelled) setProviders(result);
      });
    };
    load();
    // Asked without a connection (someone who signed out offline is looking at
    // this page), the answer is "none". Ask again when the connection is back.
    window.addEventListener('online', load);
    return () => {
      cancelled = true;
      window.removeEventListener('online', load);
    };
  }, []);

  if (!providers || (!providers.google && !providers.apple)) return null;

  const start = (provider: OAuthProvider) => {
    const target = resolveNextPath(next);
    // Both survive the round trip in this tab. Nothing else is touched:
    // unsent offline work stays exactly where it is.
    rememberIntendedPath(target);
    try {
      sessionStorage.setItem(OAUTH_PROVIDER_KEY, provider);
    } catch {
      /* noop */
    }
    externalNavigation.go(authService.oauthStartUrl(provider, target));
  };

  return (
    <div className="mt-6 space-y-3" data-testid="oauth-buttons">
      <div className="flex items-center gap-3" role="separator" aria-label="or">
        <div className="h-0.5 flex-1 bg-pg-navy/20" />
        <span className="font-body text-sm text-pg-text-secondary">or</span>
        <div className="h-0.5 flex-1 bg-pg-navy/20" />
      </div>

      {providers.standIn && (
        <p
          data-testid="oauth-standin-note"
          className="rounded-lg border-2 border-dashed border-pg-navy/40 bg-pg-yellow/20 px-3 py-2 text-center font-body text-xs text-pg-text"
        >
          Local test sign-in: these buttons use a stand-in, not real Google or Apple.
        </p>
      )}

      {providers.google && (
        <button
          type="button"
          onClick={() => start('google')}
          data-testid="oauth-google"
          className={`${BUTTON_BASE} border border-[#747775] bg-white text-[#1F1F1F] hover:bg-[#F2F2F2]`}
        >
          <GoogleLogo />
          <span>Continue with Google</span>
        </button>
      )}

      {providers.apple && (
        <button
          type="button"
          onClick={() => start('apple')}
          data-testid="oauth-apple"
          className={`${BUTTON_BASE} border border-black bg-black text-white hover:bg-[#1F1F1F] dark:border-white/70`}
        >
          <AppleLogo />
          <span>Continue with Apple</span>
        </button>
      )}
    </div>
  );
};
