import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AlertTriangle } from 'lucide-react';
import { AuthLayout } from '@/components/auth/AuthLayout';
import { BrainLifting } from '@/components/common/BrainLifting';
import { useAuthStore } from '@/store/authStore';
import { needsStudyLevel } from '@/services/auth.service';
import type { User } from '@/services/auth.service';
import { clearIntendedPath, resolveNextPath } from '@/lib/authNavigation';
import { describeApiError } from '@/lib/apiErrors';

interface CallbackParams {
  code: string | null;
  next: string | null;
  error: string | null;
}

/** `code` and `next` arrive in the fragment; a provider error may be in either place. */
function readCallbackParams(): CallbackParams {
  const fragment = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const query = new URLSearchParams(window.location.search);
  return {
    code: fragment.get('code'),
    next: fragment.get('next') ?? query.get('next'),
    error: fragment.get('error') ?? query.get('error'),
  };
}

function providerErrorMessage(error: string): string {
  switch (error) {
    case 'access_denied':
    case 'user_cancelled_authorize':
    case 'cancelled':
      return 'Sign-in was cancelled. You can try again whenever you like.';
    case 'email_not_verified':
      return "That account's email address hasn't been verified by the provider, so we can't use it to sign you in.";
    case 'state_mismatch':
    case 'invalid_state':
    case 'expired':
      return 'That sign-in attempt took too long or was interrupted. Please start again.';
    default:
      return "We couldn't complete the sign-in. Please try again.";
  }
}

type ExchangeOutcome = { user: User };

// A one-time code must be exchanged exactly once, even though React's
// StrictMode runs effects twice and the page can be re-mounted: every run
// for the same code shares one request.
const exchanges = new Map<string, Promise<ExchangeOutcome>>();

function exchangeOnce(code: string): Promise<ExchangeOutcome> {
  let pending = exchanges.get(code);
  if (!pending) {
    pending = useAuthStore.getState().completeOAuthSignIn(code);
    exchanges.set(code, pending);
  }
  return pending;
}

/**
 * Where the server sends the browser after Google or Apple
 * (`/auth/callback#code=…&next=…`). Finishes the sign-in and moves on.
 */
export const OAuthCallbackPage: React.FC = () => {
  const navigate = useNavigate();
  // Read during the first render, before the fragment is removed below.
  const [params] = useState(readCallbackParams);
  const [error, setError] = useState<string | null>(() => (params.error ? providerErrorMessage(params.error) : null));

  useEffect(() => {
    // The code must not linger in the address bar or in history.
    if (window.location.hash || window.location.search) {
      window.history.replaceState(window.history.state, '', window.location.pathname);
    }

    if (params.error) return;

    let cancelled = false;

    const finish = (user: User) => {
      const next = resolveNextPath(params.next);
      clearIntendedPath();
      if (needsStudyLevel(user)) {
        navigate(`/auth/complete-profile?next=${encodeURIComponent(next)}`, { replace: true, state: { next } });
      } else {
        navigate(next, { replace: true });
      }
    };

    if (!params.code) {
      // Opened directly, or reloaded after the code was already used.
      const { isAuthenticated, user } = useAuthStore.getState();
      if (isAuthenticated && user) finish(user);
      else setError('This sign-in link is incomplete. Please sign in again.');
      return;
    }

    exchangeOnce(params.code)
      .then(({ user }) => {
        if (!cancelled) finish(user);
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(describeApiError(reason));
      });

    return () => {
      cancelled = true;
    };
  }, [navigate, params]);

  if (error) {
    return (
      <AuthLayout>
        <div className="glass-auth p-5 sm:p-8 text-center" role="alert" data-testid="oauth-callback-error">
          <div className="w-16 h-16 rounded-full bg-pg-coral/20 flex items-center justify-center mx-auto mb-4">
            <AlertTriangle className="w-8 h-8 text-pg-coral" aria-hidden="true" />
          </div>
          <h1 className="font-heading text-2xl text-pg-navy mb-2">Sign-in didn't finish</h1>
          <p className="text-pg-text-secondary text-sm mb-6">{error}</p>
          <Link to="/auth/login" replace className="pg-btn pg-btn-coral w-full justify-center" data-testid="oauth-callback-back">
            Back to sign in
          </Link>
        </div>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout>
      <div className="glass-auth p-5 sm:p-8 text-center" data-testid="oauth-callback-progress">
        <BrainLifting message="Signing you in..." size="sm" />
      </div>
    </AuthLayout>
  );
};
