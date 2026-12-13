import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { API_BASE_URL } from '@/config/constants';
import { createAuthTestServer } from '@/test/authTestServer';
import type { AuthTestServer } from '@/test/authTestServer';
import { connectTestServer, renderAuthApp, resetAuthState } from '@/test/renderAuthApp';
import { useAuthStore } from '@/store/authStore';
import { authService } from '@/services/auth.service';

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

const currentPage = async () => (await screen.findByTestId('app-page')).textContent;

async function fillSignUp(user: ReturnType<typeof userEvent.setup>, overrides: { level?: string | null; terms?: boolean } = {}) {
  await user.type(await screen.findByTestId('register-name'), 'Nia Newcomer');
  await user.type(screen.getByTestId('register-email'), 'nia@example.com');
  await user.type(screen.getByTestId('register-password'), 'Str0ng!Pass');
  await user.type(screen.getByTestId('register-confirm-password'), 'Str0ng!Pass');
  if (overrides.level !== null) {
    await user.selectOptions(screen.getByTestId('register-study-level'), overrides.level ?? 'middle_school');
  }
  if (overrides.terms !== false) {
    await user.click(screen.getByTestId('register-terms'));
  }
}

beforeEach(async () => {
  vi.clearAllMocks();
  server = createAuthTestServer(API_BASE_URL);
  server.addAccount({ id: 'user-a', tier: 'premium', studentType: 'college' });
  vi.stubGlobal('fetch', server.fetchMock);
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
  connectTestServer(server);
  (authService as unknown as { providersPromise: unknown }).providersPromise = null;
  await resetAuthState();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sign-up page', () => {
  it('uses the dropdown component for the study level, with the five levels', async () => {
    renderAuthApp({ entries: ['/auth/register'] });

    const level = (await screen.findByTestId('register-study-level')) as HTMLSelectElement;
    expect(level.tagName).toBe('SELECT');
    // Drawn by components/ui/Select: wrapper plus a separate arrow compartment.
    const wrapper = level.closest('[data-dropdown]');
    expect(wrapper).not.toBeNull();
    expect(wrapper!.querySelector('[data-dropdown-arrow]')).not.toBeNull();
    expect(screen.getByLabelText('I am a...')).toBe(level);
    expect(level.value).toBe('');
    expect(Array.from(level.options).map((option) => [option.value, option.textContent])).toEqual([
      ['', 'Select your level'],
      ['elementary', 'Elementary'],
      ['middle_school', 'Middle School'],
      ['high_school', 'High School'],
      ['college', 'College'],
      ['adult', 'Adult Learner'],
    ]);
  });

  it('links the terms and the privacy policy to the routes that exist', async () => {
    renderAuthApp({ entries: ['/auth/register'] });
    const form = await screen.findByTestId('register-form');

    expect(within(form).getByRole('link', { name: 'Terms of Service' })).toHaveAttribute('href', '/terms');
    expect(within(form).getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute('href', '/privacy');

    await userEvent.setup().click(within(form).getByRole('link', { name: 'Terms of Service' }));
    expect(await screen.findByTestId('public-page')).toHaveTextContent('terms');
  });

  it('creates the account, signs the visitor in directly, and never sends a role', async () => {
    const user = userEvent.setup();
    renderAuthApp({ entries: ['/auth/register'] });

    await fillSignUp(user, { level: 'middle_school' });
    await user.click(screen.getByTestId('register-submit'));

    // No "check your email" step: straight into the app.
    expect(await currentPage()).toBe('/dashboard');
    expect(screen.queryByTestId('complete-profile-form')).not.toBeInTheDocument();

    const [request] = server.requestsTo('/auth/sign-up/email');
    expect(request.body).toEqual({ email: 'nia@example.com', password: 'Str0ng!Pass', name: 'Nia Newcomer', studentType: 'middle_school' });
    expect(Object.keys(request.body as object)).not.toContain('role');

    const state = useAuthStore.getState();
    expect(state.isAuthenticated).toBe(true);
    expect(localStorage.getItem('authToken')).toBe(state.token);
    // The shape the Profile page reads (`user.student_type`).
    expect(state.user).toMatchObject({ email: 'nia@example.com', name: 'Nia Newcomer', student_type: 'middle_school', studentType: 'middle_school' });
    expect(JSON.parse(localStorage.getItem('user_data') ?? '{}')).toMatchObject({ student_type: 'middle_school', studentType: 'middle_school' });
    expect(syncMock.start).toHaveBeenCalledWith(state.user!.id);
    expect(toastMock.error).not.toHaveBeenCalled();
  });

  it('returns a new account to the page it originally asked for', async () => {
    const user = userEvent.setup();
    renderAuthApp({ entries: [{ pathname: '/auth/register', state: { from: '/quiz/q3/take' } }] });

    await fillSignUp(user);
    await user.click(screen.getByTestId('register-submit'));

    expect(await currentPage()).toBe('/quiz/q3/take');
  });

  it('asks for a study level before sending anything', async () => {
    const user = userEvent.setup();
    renderAuthApp({ entries: ['/auth/register'] });

    await fillSignUp(user, { level: null });
    await user.click(screen.getByTestId('register-submit'));

    expect(await screen.findByText('Please select a student type')).toBeInTheDocument();
    expect(screen.getByTestId('register-study-level')).toHaveAttribute('aria-invalid', 'true');
    expect(server.requestsTo('/auth/sign-up/email')).toHaveLength(0);
  });

  it('requires the terms to be accepted', async () => {
    const user = userEvent.setup();
    renderAuthApp({ entries: ['/auth/register'] });

    await fillSignUp(user, { terms: false });
    await user.click(screen.getByTestId('register-submit'));

    expect(await screen.findByText('You must accept the terms and conditions')).toBeInTheDocument();
    expect(server.requestsTo('/auth/sign-up/email')).toHaveLength(0);
  });

  it("shows the server's reason when the email is taken, and stays on the form", async () => {
    server.addAccount({ id: 'taken', email: 'nia@example.com' });
    const user = userEvent.setup();
    renderAuthApp({ entries: ['/auth/register'] });

    await fillSignUp(user);
    await user.click(screen.getByTestId('register-submit'));

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('An account with this email already exists'));
    expect(screen.getByTestId('register-form')).toBeInTheDocument();
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });

  it('says how long to wait when sign-up is rate limited', async () => {
    server.fetchMock.mockImplementation(async (input) => {
      if (String(input).endsWith('/auth/sign-up/email')) {
        return new Response(JSON.stringify({ error: { message: 'Too many requests' } }), { status: 429, headers: { 'Retry-After': '300' } });
      }
      return new Response(JSON.stringify({ flags: [] }), { status: 200 });
    });
    const user = userEvent.setup();
    renderAuthApp({ entries: ['/auth/register'] });

    await fillSignUp(user);
    await user.click(screen.getByTestId('register-submit'));

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('Too many attempts. Try again in 5 minutes.'));
    expect(toastMock.error).toHaveBeenCalledTimes(1);
  });
});

describe('sign-in page', () => {
  async function submit(user: ReturnType<typeof userEvent.setup>, email: string, password: string) {
    await user.type(await screen.findByTestId('login-email'), email);
    await user.type(screen.getByTestId('login-password'), password);
    await user.click(screen.getByTestId('login-submit'));
  }

  it('has labelled, full-width fields that password managers understand', async () => {
    renderAuthApp({ entries: ['/auth/login'] });

    const email = await screen.findByLabelText('Email');
    const password = screen.getByLabelText('Password');
    expect(email).toBe(screen.getByTestId('login-email'));
    expect(email).toHaveAttribute('autocomplete', 'email');
    expect(password).toHaveAttribute('autocomplete', 'current-password');
    expect(email.className).toContain('w-full');
    expect(password.className).toContain('w-full');
    expect(screen.getByRole('link', { name: 'Forgot password?' })).toHaveAttribute('href', '/auth/forgot-password');
  });

  it('says "Try again in N minutes" from Retry-After when sign-in is rate limited', async () => {
    server.fetchMock.mockImplementation(async (input) => {
      if (String(input).endsWith('/auth/sign-in/email')) {
        return new Response(JSON.stringify({ error: { message: 'Too many requests, please try again later.' } }), {
          status: 429,
          headers: { 'Retry-After': '900' },
        });
      }
      return new Response(JSON.stringify({ flags: [] }), { status: 200 });
    });
    const user = userEvent.setup();
    renderAuthApp({ entries: ['/auth/login'] });

    await submit(user, 'user-a@example.com', 'wrong-password');

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('Too many attempts. Try again in 15 minutes.'));
    expect(toastMock.error).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('login-form')).toBeInTheDocument();
  });

  it('shows the reason for a wrong password once, and lets the visitor try again', async () => {
    const user = userEvent.setup();
    renderAuthApp({ entries: ['/auth/login'] });

    await submit(user, 'user-a@example.com', 'wrong-password');

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('Invalid email or password'));
    expect(toastMock.error).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('login-submit')).toBeEnabled();

    await user.clear(screen.getByTestId('login-password'));
    await user.type(screen.getByTestId('login-password'), 'Passw0rd!');
    await user.click(screen.getByTestId('login-submit'));
    expect(await currentPage()).toBe('/dashboard');
  });

  it('explains a lost connection instead of a generic failure', async () => {
    const user = userEvent.setup();
    renderAuthApp({ entries: ['/auth/login'] });
    await screen.findByTestId('login-form');
    server.state.online = false;

    await submit(user, 'user-a@example.com', 'Passw0rd!');

    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith("Couldn't reach BrainLift. Check your connection and try again."),
    );
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });

  it('validates the email before sending anything', async () => {
    const user = userEvent.setup();
    renderAuthApp({ entries: ['/auth/login'] });

    await submit(user, 'not-an-email', 'Passw0rd!');

    expect(await screen.findByText('Invalid email address')).toBeInTheDocument();
    expect(server.requestsTo('/auth/sign-in/email')).toHaveLength(0);
  });
});
