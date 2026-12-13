import { StrictMode } from 'react';
import type { ReactElement } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { render } from '@testing-library/react';
import { AuthBootstrap } from '@/components/auth/AuthBootstrap';
import { ProtectedRoute } from '@/components/auth/ProtectedRoute';
import { LoginPage } from '@/pages/auth/LoginPage';
import { RegisterPage } from '@/pages/auth/RegisterPage';
import { OAuthCallbackPage } from '@/pages/auth/OAuthCallbackPage';
import { CompleteProfilePage } from '@/pages/auth/CompleteProfilePage';
import { useAuthStore } from '@/store/authStore';
import { featureFlagsService } from '@/services/featureFlags.service';
import api from '@/services/api';
import { setAppNavigator } from '@/lib/authNavigation';
import type { AuthTestServer } from '@/test/authTestServer';
import { AppPage, PublicPage } from '@/test/AuthAppStubs';

interface RenderOptions {
  /** Router entries; the last one is the current page. A string is a path, an object may carry state. */
  entries?: Array<string | { pathname: string; search?: string; hash?: string; state?: unknown }>;
  /** Render the app-level bootstrap (session restore, other tabs, online re-check). */
  bootstrap?: boolean;
  /** Wrap in React.StrictMode (effects run twice, as in development). */
  strict?: boolean;
  /** Extra element rendered inside the protected area's page, e.g. something that fires requests. */
  appPage?: ReactElement;
}

/**
 * The app's real auth routes and guards around stub screens, in a memory
 * router. Mirrors the route layout in App.tsx.
 */
export function renderAuthApp({ entries = ['/dashboard'], bootstrap = false, strict = false, appPage }: RenderOptions = {}) {
  const tree = (
    <MemoryRouter initialEntries={entries}>
      {bootstrap && <AuthBootstrap />}
      <Routes>
        <Route path="/" element={<PublicPage name="landing" />} />
        <Route path="/terms" element={<PublicPage name="terms" />} />
        <Route path="/privacy" element={<PublicPage name="privacy" />} />
        <Route path="/auth/login" element={<LoginPage />} />
        <Route path="/auth/register" element={<RegisterPage />} />
        <Route path="/auth/forgot-password" element={<PublicPage name="forgot-password" />} />
        <Route path="/auth/callback" element={<OAuthCallbackPage />} />
        <Route element={<ProtectedRoute onboarding />}>
          <Route path="/auth/complete-profile" element={<CompleteProfilePage />} />
        </Route>
        <Route element={<ProtectedRoute />}>
          <Route path="*" element={appPage ?? <AppPage />} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}

/** Points both transports at the fake server and forgets the feature-flag cache. */
export function connectTestServer(server: AuthTestServer): void {
  api.defaults.adapter = server.axiosAdapter;
  featureFlagsService.clearCache();
}

/** Signs out whoever a previous test left signed in and returns the store to a clean signed-out state. */
export async function resetAuthState(): Promise<void> {
  if (useAuthStore.getState().isAuthenticated) {
    // No router is mounted between tests; give sign-out somewhere harmless to navigate.
    setAppNavigator(() => {});
    await useAuthStore.getState().logout();
    setAppNavigator(null);
  }
  localStorage.clear();
  sessionStorage.clear();
  useAuthStore.setState({
    user: null,
    token: null,
    isAuthenticated: false,
    isLoading: false,
    isCheckingAuth: false,
    tier: null,
    signOutReason: null,
    notice: null,
  });
}
