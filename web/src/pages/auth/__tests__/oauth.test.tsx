import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { API_BASE_URL } from '@/config/constants';
import { createAuthTestServer } from '@/test/authTestServer';
import type { AuthTestServer } from '@/test/authTestServer';
import { connectTestServer, renderAuthApp, resetAuthState } from '@/test/renderAuthApp';
import { useAuthStore } from '@/store/authStore';
import { authService } from '@/services/auth.service';
import { externalNavigation } from '@/lib/authNavigation';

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
let leaveSite: ReturnType<typeof vi.spyOn>;

/** Puts the browser where the server's redirect would: /auth/callback with a fragment and/or query. */
function arriveAtCallback(suffix: string) {
  window.history.replaceState(null, '', `/auth/callback${suffix}`);
}

const currentPage = async () => (await screen.findByTestId('app-page')).textContent;

beforeEach(async () => {
  vi.clearAllMocks();
  server = createAuthTestServer(API_BASE_URL);
  server.addAccount({ id: 'existing', tier: 'premium', studentType: 'college' });
  server.addAccount({ id: 'brand-new', tier: 'premium', studentType: null });
  vi.stubGlobal('fetch', server.fetchMock);
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
  connectTestServer(server);
  (authService as unknown as { providersPromise: unknown }).providersPromise = null;
  await resetAuthState();
  window.history.replaceState(null, '', '/');
  leaveSite = vi.spyOn(externalNavigation, 'go').mockImplementation(() => {});
});

afterEach(() => {
  leaveSite.mockRestore();
  vi.unstubAllGlobals();
});

describe('provider buttons', () => {
  it.each(['/auth/login', '/auth/register'])('shows no buttons on %s when no provider is configured', async (path) => {
    renderAuthApp({ entries: [path] });

    await screen.findByTestId(path.endsWith('login') ? 'login-form' : 'register-form');
    await waitFor(() => expect(server.requestsTo('/auth/providers')).toHaveLength(1));

    expect(screen.queryByTestId('oauth-google')).not.toBeInTheDocument();
    expect(screen.queryByTestId('oauth-apple')).not.toBeInTheDocument();
    expect(screen.queryByTestId('oauth-standin-note')).not.toBeInTheDocument();
    expect(screen.queryByTestId('oauth-buttons')).not.toBeInTheDocument();
  });

  it.each(['/auth/login', '/auth/register'])('shows only the enabled provider on %s', async (path) => {
    server.state.providers = { google: true, apple: false, standIn: false };
    renderAuthApp({ entries: [path] });

    const google = await screen.findByTestId('oauth-google');
    expect(google).toHaveAccessibleName('Continue with Google');
    expect(screen.queryByTestId('oauth-apple')).not.toBeInTheDocument();
    expect(screen.queryByTestId('oauth-standin-note')).not.toBeInTheDocument();
  });

  it('shows both buttons with their names when both are enabled', async () => {
    server.state.providers = { google: true, apple: true, standIn: false };
    renderAuthApp({ entries: ['/auth/login'] });

    expect(await screen.findByRole('button', { name: 'Continue with Google' })).toBe(screen.getByTestId('oauth-google'));
    expect(screen.getByRole('button', { name: 'Continue with Apple' })).toBe(screen.getByTestId('oauth-apple'));
    // Under an "or" divider, after the password form.
    const buttons = screen.getByTestId('oauth-buttons');
    expect(within(buttons).getByText('or')).toBeInTheDocument();
    expect(screen.getByTestId('login-form').compareDocumentPosition(buttons) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // No Facebook, nothing else.
    expect(within(buttons).getAllByRole('button')).toHaveLength(2);
  });

  it('labels the stand-in clearly above the buttons', async () => {
    server.state.providers = { google: true, apple: true, standIn: true };
    renderAuthApp({ entries: ['/auth/register'] });

    const note = await screen.findByTestId('oauth-standin-note');
    expect(note).toHaveTextContent('Local test sign-in: these buttons use a stand-in, not real Google or Apple.');
    expect(note.compareDocumentPosition(screen.getByTestId('oauth-google')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows no buttons and no error when the lookup fails', async () => {
    server.state.online = false;
    renderAuthApp({ entries: ['/auth/login'] });

    await screen.findByTestId('login-form');
    await waitFor(() => expect(server.requestsTo('/auth/providers')).toHaveLength(1));

    expect(screen.queryByTestId('oauth-buttons')).not.toBeInTheDocument();
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it('asks the server for providers once per session, however many pages show the buttons', async () => {
    server.state.providers = { google: true, apple: true, standIn: false };
    const login = renderAuthApp({ entries: ['/auth/login'] });
    await screen.findByTestId('oauth-google');
    login.unmount();

    renderAuthApp({ entries: ['/auth/register'] });
    await screen.findByTestId('oauth-google');

    expect(server.requestsTo('/auth/providers')).toHaveLength(1);
  });

  it('sends the browser to the server start address with the intended page, clearing nothing', async () => {
    server.state.providers = { google: true, apple: true, standIn: false };
    // Unsent work and other local state of whoever used this browser before.
    localStorage.setItem('brainlift:pending-signout', '["old-token"]');
    localStorage.setItem('unrelated', 'keep me');
    renderAuthApp({ entries: ['/flashcards/d1/study?card=2'] });
    const apple = await screen.findByTestId('oauth-apple');
    const before = { ...localStorage };

    await userEvent.setup().click(apple);

    expect(leaveSite).toHaveBeenCalledTimes(1);
    expect(leaveSite).toHaveBeenCalledWith(
      `${API_BASE_URL}/oauth/web/apple/start?next=${encodeURIComponent('/flashcards/d1/study?card=2')}`,
    );
    expect({ ...localStorage }).toEqual(before);
    expect(sessionStorage.getItem('brainlift:intended-path')).toBe('/flashcards/d1/study?card=2');
  });

  it('starts Google with the dashboard when no page was asked for', async () => {
    server.state.providers = { google: true, apple: false, standIn: false };
    renderAuthApp({ entries: ['/auth/register'] });

    await userEvent.setup().click(await screen.findByTestId('oauth-google'));

    expect(leaveSite).toHaveBeenCalledWith(`${API_BASE_URL}/oauth/web/google/start?next=%2Fdashboard`);
  });
});

describe('/auth/callback', () => {
  it('exchanges the code exactly once (even in StrictMode), removes it from the address, and opens the intended page', async () => {
    const code = server.issueOAuthCode('existing');
    arriveAtCallback(`#code=${code}&next=${encodeURIComponent('/quiz/q1/take?resume=1')}`);

    renderAuthApp({ entries: ['/auth/callback'], strict: true });

    expect(await currentPage()).toBe('/quiz/q1/take?resume=1');
    expect(server.requestsTo('/oauth/web/exchange')).toHaveLength(1);
    expect(server.requestsTo('/oauth/web/exchange')[0].body).toEqual({ code });
    // The one-time code is gone from the address bar and from history.
    expect(window.location.hash).toBe('');
    expect(window.location.href).not.toContain(code);
    // Signed in the same way a password sign-in is.
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(useAuthStore.getState().user?.id).toBe('existing');
    expect(localStorage.getItem('authToken')).toBe(useAuthStore.getState().token);
    expect(JSON.parse(localStorage.getItem('user_data') ?? '{}').id).toBe('existing');
    expect(syncMock.start).toHaveBeenCalledTimes(1);
    expect(syncMock.start).toHaveBeenCalledWith('existing');
    expect(screen.queryByTestId('complete-profile-form')).not.toBeInTheDocument();
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it('falls back to the remembered page, then the dashboard, when the server sends no usable next', async () => {
    sessionStorage.setItem('brainlift:intended-path', '/files?folder=2');
    arriveAtCallback(`#code=${server.issueOAuthCode('existing')}&next=${encodeURIComponent('//evil.example')}`);
    const first = renderAuthApp({ entries: ['/auth/callback'] });
    expect(await currentPage()).toBe('/files?folder=2');
    expect(sessionStorage.getItem('brainlift:intended-path')).toBeNull();
    first.unmount();

    await act(async () => {
      await resetAuthState();
    });
    arriveAtCallback(`#code=${server.issueOAuthCode('existing')}`);
    renderAuthApp({ entries: ['/auth/callback'] });
    expect(await currentPage()).toBe('/dashboard');
  });

  it('asks a new account only for the study level, saves it, then opens the intended page', async () => {
    const code = server.issueOAuthCode('brand-new', { isNewUser: true });
    arriveAtCallback(`#code=${code}&next=${encodeURIComponent('/flashcards?filter=due')}`);
    const user = userEvent.setup();

    renderAuthApp({ entries: ['/auth/callback'] });

    const form = await screen.findByTestId('complete-profile-form');
    // Exactly one question.
    expect(within(form).getAllByRole('combobox')).toHaveLength(1);
    expect(within(form).queryAllByRole('textbox')).toHaveLength(0);
    const level = screen.getByTestId('complete-profile-level') as HTMLSelectElement;
    expect(level.tagName).toBe('SELECT');
    expect(level.closest('[data-dropdown]')).not.toBeNull();
    expect(Array.from(level.options).filter((option) => option.value).map((option) => option.value)).toEqual([
      'elementary',
      'middle_school',
      'high_school',
      'college',
      'adult',
    ]);

    // Submitting without choosing explains itself and saves nothing.
    await user.click(screen.getByTestId('complete-profile-submit'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose your study level to continue.');
    expect(server.requestsTo('/user/profile')).toHaveLength(0);

    await user.selectOptions(level, 'college');
    await user.click(screen.getByTestId('complete-profile-submit'));

    expect(await currentPage()).toBe('/flashcards?filter=due');
    const saves = server.requestsTo('/user/profile');
    expect(saves).toHaveLength(1);
    expect(saves[0].method).toBe('PUT');
    expect(saves[0].body).toEqual({ studentType: 'college' });
    expect(server.account('brand-new')!.studentType).toBe('college');
    // The stored user now has the level, in both spellings.
    expect(JSON.parse(localStorage.getItem('user_data') ?? '{}')).toMatchObject({ studentType: 'college', student_type: 'college' });
    expect(useAuthStore.getState().user).toMatchObject({ studentType: 'college', student_type: 'college' });
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it('keeps the new account on the study-level step, with the reason, when saving fails', async () => {
    arriveAtCallback(`#code=${server.issueOAuthCode('brand-new', { isNewUser: true })}`);
    const user = userEvent.setup();
    renderAuthApp({ entries: ['/auth/callback'] });
    await user.selectOptions(await screen.findByTestId('complete-profile-level'), 'adult');

    server.state.online = false;
    await user.click(screen.getByTestId('complete-profile-submit'));

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't reach BrainLift. Check your connection and try again.");
    expect(screen.getByTestId('complete-profile-form')).toBeInTheDocument();
    expect(toastMock.error).not.toHaveBeenCalled();

    server.state.online = true;
    await user.click(screen.getByTestId('complete-profile-submit'));
    expect(await currentPage()).toBe('/dashboard');
  });

  it('shows the password notice once after landing, and it can be dismissed', async () => {
    sessionStorage.setItem('brainlift:oauth-provider', 'google');
    arriveAtCallback(`#code=${server.issueOAuthCode('existing', { notice: 'password_reset_required' })}&next=%2Fdashboard`);
    const user = userEvent.setup();

    const view = renderAuthApp({ entries: ['/auth/callback'] });

    expect(await currentPage()).toBe('/dashboard');
    const notice = await screen.findByTestId('auth-notice');
    expect(notice).toHaveTextContent(
      'Because you signed in with Google, password sign-in for this account was turned off for your security. Use "Forgot password" if you want to set a new password.',
    );

    // Still there after a reload of the tab, until dismissed…
    view.unmount();
    renderAuthApp({ entries: ['/files'] });
    expect(await screen.findByTestId('auth-notice')).toBeInTheDocument();

    await user.click(screen.getByTestId('auth-notice-dismiss'));
    expect(screen.queryByTestId('auth-notice')).not.toBeInTheDocument();
    expect(sessionStorage.getItem('brainlift:auth-notice')).toBeNull();
    expect(useAuthStore.getState().notice).toBeNull();
  });

  it('names Apple in the notice for an Apple sign-in and shows no notice when there is none', async () => {
    sessionStorage.setItem('brainlift:oauth-provider', 'apple');
    arriveAtCallback(`#code=${server.issueOAuthCode('existing', { notice: 'password_reset_required' })}`);
    const first = renderAuthApp({ entries: ['/auth/callback'] });
    expect(await screen.findByTestId('auth-notice')).toHaveTextContent('Because you signed in with Apple,');
    first.unmount();

    await act(async () => {
      await resetAuthState();
    });
    arriveAtCallback(`#code=${server.issueOAuthCode('existing')}`);
    renderAuthApp({ entries: ['/auth/callback'] });
    expect(await currentPage()).toBe('/dashboard');
    expect(screen.queryByTestId('auth-notice')).not.toBeInTheDocument();
  });

  it.each([
    ['fragment', '#error=access_denied', 'Sign-in was cancelled.'],
    ['query', '?error=access_denied', 'Sign-in was cancelled.'],
    ['fragment (unverified email)', '#error=email_not_verified', "hasn't been verified"],
    ['fragment (unknown code)', '#error=server_error', "We couldn't complete the sign-in."],
  ])('explains a provider error passed back in the %s, with a way back to sign-in', async (_where, suffix, text) => {
    arriveAtCallback(suffix);

    renderAuthApp({ entries: ['/auth/callback'] });

    const error = await screen.findByTestId('oauth-callback-error');
    expect(error).toHaveTextContent(text);
    expect(within(error).getByRole('link', { name: 'Back to sign in' })).toHaveAttribute('href', '/auth/login');
    expect(server.requestsTo('/oauth/web/exchange')).toHaveLength(0);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('');
    expect(window.location.search).toBe('');
  });

  it('explains an expired or already-used code', async () => {
    const code = server.issueOAuthCode('existing');
    // Someone already used it.
    await authService.exchangeOAuthCode(code);
    arriveAtCallback(`#code=${code}&next=%2Fdashboard`);

    renderAuthApp({ entries: ['/auth/callback'] });

    const error = await screen.findByTestId('oauth-callback-error');
    expect(error).toHaveTextContent('This sign-in link has expired or was already used. Please sign in again.');
    expect(within(error).getByRole('link', { name: 'Back to sign in' })).toBeInTheDocument();
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it('explains a lost connection during the exchange', async () => {
    arriveAtCallback(`#code=${server.issueOAuthCode('existing')}`);
    server.state.online = false;

    renderAuthApp({ entries: ['/auth/callback'] });

    expect(await screen.findByTestId('oauth-callback-error')).toHaveTextContent(
      "Couldn't reach BrainLift. Check your connection and try again.",
    );
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it('never renders a blank page when opened with nothing in the address', async () => {
    arriveAtCallback('');

    renderAuthApp({ entries: ['/auth/callback'] });

    expect(await screen.findByTestId('oauth-callback-error')).toHaveTextContent('This sign-in link is incomplete.');
  });

  it('follows the link back to the sign-in page', async () => {
    arriveAtCallback('#error=access_denied');
    renderAuthApp({ entries: ['/auth/callback'] });

    await userEvent.setup().click(await screen.findByRole('link', { name: 'Back to sign in' }));

    expect(await screen.findByTestId('login-form')).toBeInTheDocument();
  });
});
