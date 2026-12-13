import React, { useEffect, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { clearIntendedPath, resolveNextPath } from '@/lib/authNavigation';

/**
 * Sends a signed-in visitor on a sign-in page to the page they originally
 * asked for (router state, then the remembered path), or the dashboard.
 */
export const SignedInRedirect: React.FC<{ next?: string | null }> = ({ next }) => {
  const location = useLocation();
  const from = (location.state as { from?: unknown } | null)?.from;
  // Decided once: the remembered path is cleared below and must not change the target.
  const [target] = useState(() => resolveNextPath(next, from));

  useEffect(() => {
    clearIntendedPath();
  }, []);

  return <Navigate to={target} replace />;
};
