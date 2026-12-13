import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { API_BASE_URL } from '@/config/constants';
import { createAuthTestServer } from '@/test/authTestServer';
import type { AuthTestServer } from '@/test/authTestServer';
import { connectTestServer, renderAuthApp, resetAuthState } from '@/test/renderAuthApp';
import { useAuthStore } from '@/store/authStore';

const syncMock = vi.hoisted(() => ({
  start: vi.fn(async (_userId: string) => {}),
  stop: vi.fn(async () => {}),
  requestSync: vi.fn(),
}));
const toastMock = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));

vi.mock('@/sync', () => ({ sync: syncMock }));
vi.mock('react-hot-toast', () => ({ default: toastMock }));
vi.mock('@/services/notification.service', () => ({ notificationService: { init: vi.fn(async () => {}) } }));
vi.mock('@/utils/analytics', () => ({ trackEvent: vi.fn() }));

let server: AuthTestServer;

async function signInThroughTheForm(accountId = 'user-a') {
  const account = server.account(accountId)!;
  const user = userEvent.setup();
  await user.type(await screen.findByTestId('login-email'), account.email);
  await user.type(screen.getByTestId('login-password'), account.password);
  await user.click(screen.getByTestId('login-submit'));
}

async function signInDirectly(accountId = 'user-a') {
  const account = server.account(accountId)!;
  await act(async () => {
    await useAuthStore.getState().login({ email: account.email, password: account.password });
  });
}

const currentPage = async () => (await screen.findByTestId('app-page')).textContent;

beforeEach(async () => {
  vi.clearAllMocks();
  server = createAuthTestServer(API_BASE_URL);
  server.addAccount({ id: 'user-a', tier: 'premium', studentType: 'college' });
  server.addAccount({ id: 'user-free', tier: 'free', studentType: 'college' });
  server.addAccount({ id: 'user-new', tier: 'premium', studentType: null });
  vi.stubGlobal('fetch', server.fetchMock);
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
  connectTestServer(server);
  await resetAuthState();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('intended-page redirect', () => {
  it('sends a signed-out visitor to sign-in, remembers the full address, and returns there after sign-in', async () => {
    renderAuthApp({ entries: ['/flashcards/d1/study?card=2#back'] });

    expect(await screen.findByTestId('login-form')).toBeInTheDocument();
    // Kept outside the router too, so it survives the Google/Apple round trip.
    expect(sessionStorage.getItem('brainlift:intended-path')).toBe('/flashcards/d1/study?card=2#back');

    await signInThroughTheForm();

    expect(await currentPage()).toBe('/flashcards/d1/study?card=2#back');
    expect(sessionStorage.getItem('brainlift:intended-path')).toBeNull();
    expect(syncMock.start).toHaveBeenCalledWith('user-a');
  });

  it('lands on the dashboard when no page was asked for', async () => {
    renderAuthApp({ entries: ['/auth/login'] });

    await signInThroughTheForm();

    expect(await currentPage()).toBe('/dashboard');
  });

  it.each([
    ['an absolute URL', 'https://evil.example/phish'],
    ['a protocol-relative URL', '//evil.example/phish'],
    ['a backslash URL', '/\\evil.example/phish'],
    ['a javascript: URL', 'javascript:alert(1)'],
    ['a sign-in page (loop)', '/auth/login'],
  ])('ignores %s passed as the page to return to', async (_label, from) => {
    renderAuthApp({ entries: [{ pathname: '/auth/login', state: { from } }] });

    await signInThroughTheForm();

    expect(await currentPage()).toBe('/dashboard');
  });

  it('ignores an unsafe address planted in sessionStorage', async () => {
    sessionStorage.setItem('brainlift:intended-path', '//evil.example/phish');
    renderAuthApp({ entries: ['/auth/login'] });

    await signInThroughTheForm();

    expect(await currentPage()).toBe('/dashboard');
  });

  it('keeps the intended page when the visitor switches from sign-in to sign-up', async () => {
    renderAuthApp({ entries: ['/quiz/q7/take'] });
    const user = userEvent.setup();

    await user.click(await screen.findByRole('link', { name: 'Sign up' }));
    expect(await screen.findByTestId('register-form')).toBeInTheDocument();

    await signInDirectly();

    expect(await currentPage()).toBe('/quiz/q7/take');
  });

  it('sends an already signed-in visitor away from sign-in and sign-up', async () => {
    await signInDirectly();

    const first = renderAuthApp({ entries: ['/auth/login'] });
    expect(await currentPage()).toBe('/dashboard');
    expect(screen.queryByTestId('login-form')).not.toBeInTheDocument();
    first.unmount();

    const second = renderAuthApp({ entries: ['/auth/register'] });
    expect(await currentPage()).toBe('/dashboard');
    expect(screen.queryByTestId('register-form')).not.toBeInTheDocument();
    second.unmount();

    sessionStorage.setItem('brainlift:intended-path', '/files?folder=3');
    renderAuthApp({ entries: ['/auth/login'] });
    expect(await currentPage()).toBe('/files?folder=3');
  });

  it('returns to the page the student was on after their session expires', async () => {
    await signInDirectly();
    renderAuthApp({ entries: ['/flashcards/d9/review?filter=due'] });
    expect(await currentPage()).toBe('/flashcards/d9/review?filter=due');

    await act(async () => {
      await useAuthStore.getState().logout({ reason: 'expired' });
    });

    expect(await screen.findByTestId('login-form')).toBeInTheDocument();
    expect(toastMock).toHaveBeenCalledWith('Your session has expired. Please sign in again.', { id: 'session-expired' });
    expect(toastMock.error).not.toHaveBeenCalled();

    await signInThroughTheForm();

    expect(await currentPage()).toBe('/flashcards/d9/review?filter=due');
  });

  it('does not carry the previous student\'s page over a deliberate sign-out', async () => {
    await signInDirectly();
    renderAuthApp({ entries: ['/flashcards/d9/review'], bootstrap: true });
    expect(await currentPage()).toBe('/flashcards/d9/review');

    await act(async () => {
      await useAuthStore.getState().logout();
    });

    expect(await screen.findByTestId('login-form')).toBeInTheDocument();
    expect(sessionStorage.getItem('brainlift:intended-path')).toBeNull();

    await signInThroughTheForm('user-free');

    // The next student starts at the front door (here: the paywall for their free plan), not on A's deck.
    await waitFor(() => expect(screen.queryByTestId('login-form')).not.toBeInTheDocument());
    expect(screen.queryByText('/flashcards/d9/review')).not.toBeInTheDocument();
  });
});

describe('ProtectedRoute and things that fail', () => {
  it('opens the app offline from what is remembered: no "Access Restricted", no paywall', async () => {
    await signInDirectly();
    // A first online visit has left the flags and the tier on this browser.
    const online = renderAuthApp({ entries: ['/dashboard'] });
    expect(await currentPage()).toBe('/dashboard');
    online.unmount();
    expect(localStorage.getItem('brainlift:feature-flags')).not.toBeNull();
    expect(localStorage.getItem('brainlift:user:user-a:tier')).toBe('premium');

    server.state.online = false;
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
    renderAuthApp({ entries: ['/quizzes'] });

    expect(await currentPage()).toBe('/quizzes');
    expect(screen.queryByText('Access Restricted')).not.toBeInTheDocument();
    expect(screen.queryByText('Web access is for subscribers')).not.toBeInTheDocument();
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it('does not show "Access Restricted" or the paywall when the requests fail and nothing is remembered', async () => {
    await signInDirectly();
    localStorage.removeItem('brainlift:user:user-a:tier');
    useAuthStore.setState({ tier: null });
    server.state.online = false;

    renderAuthApp({ entries: ['/files'] });

    expect(await currentPage()).toBe('/files');
    expect(screen.queryByText('Access Restricted')).not.toBeInTheDocument();
    expect(screen.queryByText('Web access is for subscribers')).not.toBeInTheDocument();
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it('shows the paywall only for a tier the server actually reported as free', async () => {
    await signInDirectly('user-free');

    renderAuthApp({ entries: ['/files'] });

    expect(await screen.findByText('Web access is for subscribers')).toBeInTheDocument();
  });

  it('shows "Access Restricted" only when the server actually switched web access off', async () => {
    await signInDirectly();
    server.fetchMock.mockImplementation(async (input) => {
      if (String(input).endsWith('/feature-flags')) {
        return new Response(JSON.stringify({ flags: [{ id: 'web-login-enabled', name: '', description: '', enabled: false }] }), { status: 200 });
      }
      throw new TypeError('Failed to fetch');
    });

    renderAuthApp({ entries: ['/files'] });

    expect(await screen.findByText('Access Restricted')).toBeInTheDocument();
  });

  it('waits, without redirecting, while a first visit is still asking the server about a session', async () => {
    useAuthStore.setState({ isCheckingAuth: true });

    renderAuthApp({ entries: ['/dashboard'] });

    expect(screen.queryByTestId('login-form')).not.toBeInTheDocument();
    expect(screen.queryByTestId('app-page')).not.toBeInTheDocument();

    act(() => {
      useAuthStore.setState({ isCheckingAuth: false });
    });
    expect(await screen.findByTestId('login-form')).toBeInTheDocument();
  });
});

describe('study level step', () => {
  it('brings a signed-in user without a study level to the profile step from anywhere, carrying the page', async () => {
    await signInDirectly('user-new');

    renderAuthApp({ entries: ['/flashcards?filter=due'] });

    expect(await screen.findByTestId('complete-profile-form')).toBeInTheDocument();
    expect(screen.queryByTestId('app-page')).not.toBeInTheDocument();
  });

  it('never shows the step to a user who already has a study level', async () => {
    await signInDirectly();

    renderAuthApp({ entries: ['/auth/complete-profile?next=/files'] });

    expect(await currentPage()).toBe('/files');
    expect(screen.queryByTestId('complete-profile-form')).not.toBeInTheDocument();
  });

  it('does not send a user stored by an older build (no study-level field) to the step', async () => {
    await signInDirectly();
    const legacy = { id: 'user-a', email: 'user-a@example.com', username: 'user-a', createdAt: '2025-01-01T00:00:00.000Z' };
    useAuthStore.setState({ user: legacy });

    renderAuthApp({ entries: ['/dashboard'] });

    expect(await currentPage()).toBe('/dashboard');
  });

  it('requires sign-in for the step itself', async () => {
    renderAuthApp({ entries: ['/auth/complete-profile'] });

    expect(await screen.findByTestId('login-form')).toBeInTheDocument();
  });
});
