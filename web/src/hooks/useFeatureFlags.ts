import { useState, useEffect } from 'react';
import { featureFlagsService } from '@/services/featureFlags.service';

interface UseFeatureFlagsResult {
  isWebLoginEnabled: boolean;
  isLoading: boolean;
  error: boolean;
}

/**
 * Starts from the last values the server gave (kept across visits), so the
 * app never waits on the network once it has been opened here before, and
 * refreshes them in the background.
 */
export function useFeatureFlags(): UseFeatureFlagsResult {
  const [lastKnown] = useState(() => featureFlagsService.getCachedFlags());
  const [isWebLoginEnabled, setIsWebLoginEnabled] = useState(lastKnown?.['web-login-enabled'] ?? true);
  const [isLoading, setIsLoading] = useState(lastKnown === null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let cancelled = false;

    featureFlagsService
      .isWebLoginEnabled()
      .then((webLoginEnabled) => {
        if (cancelled) return;
        setIsWebLoginEnabled(webLoginEnabled);
        setError(false);
      })
      .catch(() => {
        // The last known value stays; with none, default to enabled so
        // nobody is locked out by a failed request.
        if (!cancelled) setError(true);
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  return { isWebLoginEnabled, isLoading, error };
}
