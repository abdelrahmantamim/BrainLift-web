import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import toast from 'react-hot-toast';

const env = vi.hoisted(() => ({
  online: true,
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  install: { canPrompt: false, installed: false, platform: 'desktop-chromium', prompt: vi.fn() },
  status: { state: 'saved', online: true, pendingChanges: 0, pendingUploads: 0, needsAttention: 0, lastSyncedAt: null } as unknown,
  syncStatusThrows: false,
  drafts: { get: vi.fn(), set: vi.fn(), remove: vi.fn() },
}));

vi.mock('@/services/api', () => ({ default: env.api }));
vi.mock('@/hooks/useInstallPrompt', () => ({ useInstallPrompt: () => env.install }));
vi.mock('@/sync', () => ({
  useOnline: () => env.online,
  useSyncStatus: () => {
    if (env.syncStatusThrows) throw new Error('the local database could not be opened');
    return env.status;
  },
  sync: { drafts: env.drafts },
}));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import { SettingsPage } from './SettingsPage';
import { useUIStore } from '@/store/uiStore';

const httpError = (status: number, data: unknown) => ({ isAxiosError: true, response: { status, data } });
const networkError = () => ({ isAxiosError: true, message: 'Network Error' });

const SECTIONS = ['settings-appearance-section', 'settings-offline-section', 'settings-privacy-section', 'settings-data-section'];

/** Every call made through the shared client, as [method, url, config]. */
function requests(): Array<[string, string, { silent?: boolean } | undefined]> {
  return [
    ...env.api.get.mock.calls.map((call) => ['get', call[0], call[1]] as [string, string, { silent?: boolean }]),
    ...env.api.delete.mock.calls.map((call) => ['delete', call[0], call[1]] as [string, string, { silent?: boolean }]),
    ...env.api.post.mock.calls.map((call) => ['post', call[0], call[2]] as [string, string, { silent?: boolean }]),
    ...env.api.put.mock.calls.map((call) => ['put', call[0], call[2]] as [string, string, { silent?: boolean }]),
  ];
}

describe('SettingsPage', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    env.online = true;
    env.syncStatusThrows = false;
    for (const method of Object.values(env.api)) method.mockReset();
    env.api.get.mockResolvedValue({ data: { success: true, blockedUsers: [] } });
    env.drafts.get.mockResolvedValue(undefined);
    env.drafts.set.mockResolvedValue(undefined);
    Object.assign(env.install, { canPrompt: false, installed: false, platform: 'desktop-chromium' });
    useUIStore.getState().setTheme('system');
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  it('shows its sections, each labelled by its heading', async () => {
    render(<SettingsPage />);

    expect(screen.getByTestId('settings-page')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Appearance' })).toBe(screen.getByTestId('settings-appearance-section'));
    expect(screen.getByRole('region', { name: 'App & offline study' })).toBe(screen.getByTestId('settings-offline-section'));
    expect(screen.getByRole('region', { name: 'Blocked users' })).toBe(screen.getByTestId('settings-privacy-section'));
    expect(screen.getByRole('region', { name: 'Data' })).toBe(screen.getByTestId('settings-data-section'));
    expect(await screen.findByTestId('blocklist-empty')).toBeInTheDocument();
  });

  it('has no Account section and no link to the profile', async () => {
    render(<SettingsPage />);
    await screen.findByTestId('blocklist-empty');

    expect(screen.queryByRole('heading', { name: /account/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/go to profile/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('offers "Add web-app shortcut" and never the words "Install app"', async () => {
    render(<SettingsPage />);
    await screen.findByTestId('blocklist-empty');

    const section = within(screen.getByTestId('settings-offline-section'));
    expect(section.getByTestId('add-shortcut-button')).toHaveTextContent('Add web-app shortcut');
    expect(section.getByTestId('add-shortcut-instructions')).toBeInTheDocument();
    expect(screen.getByTestId('settings-page').textContent).not.toMatch(/install app/i);
  });

  it('has no sync button and no offline switch', async () => {
    render(<SettingsPage />);
    await screen.findByTestId('blocklist-empty');

    expect(screen.queryByRole('button', { name: /sync/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('changes the theme', async () => {
    const user = userEvent.setup();
    render(<SettingsPage />);

    expect(screen.getByTestId('theme-system')).toHaveAttribute('aria-checked', 'true');
    await user.click(screen.getByTestId('theme-dark'));

    expect(useUIStore.getState().theme).toBe('dark');
    expect(screen.getByTestId('theme-dark')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('theme-system')).toHaveAttribute('aria-checked', 'false');
  });

  describe('never fails as a whole', () => {
    it.each([
      ['the server answers 500', () => Promise.reject(httpError(500, { error: 'Internal error' }))],
      ['the session was rejected (401)', () => Promise.reject(httpError(401, { error: { message: 'Authentication required' } }))],
      ['there is no connection', () => Promise.reject(networkError())],
      ['the answer is not what was expected', () => Promise.resolve({ data: '<html>Bad gateway</html>' })],
      ['the answer is empty', () => Promise.resolve({})],
    ])('opens with every section in place when %s', async (_label, answer) => {
      env.api.get.mockImplementation(answer);

      expect(() => render(<SettingsPage />)).not.toThrow();

      await waitFor(() => expect(screen.queryByTestId('blocklist-loading')).not.toBeInTheDocument());
      for (const section of SECTIONS) expect(screen.getByTestId(section)).toBeInTheDocument();
      expect(screen.queryByTestId('settings-section-error')).not.toBeInTheDocument();
      expect(screen.queryByText(/an error occurred/i)).not.toBeInTheDocument();
      expect(toast.error).not.toHaveBeenCalled();
      // The other sections still work.
      expect(screen.getByTestId('theme-light')).toBeEnabled();
      expect(screen.getByTestId('add-shortcut-button')).toBeEnabled();
    });

    it('keeps a failed load inside its own section, with a retry there', async () => {
      const user = userEvent.setup();
      env.api.get.mockRejectedValueOnce(httpError(503, { error: 'Service unavailable' }));
      render(<SettingsPage />);

      const privacy = within(screen.getByTestId('settings-privacy-section'));
      expect(await privacy.findByTestId('blocklist-error')).toHaveTextContent('Service unavailable');
      for (const section of SECTIONS.filter((id) => id !== 'settings-privacy-section')) {
        expect(within(screen.getByTestId(section)).queryByRole('alert')).not.toBeInTheDocument();
      }

      env.api.get.mockResolvedValue({ data: { success: true, blockedUsers: [] } });
      await user.click(privacy.getByTestId('blocklist-retry'));

      expect(await privacy.findByTestId('blocklist-empty')).toBeInTheDocument();
    });

    it('opens offline without making a request or reporting an error', () => {
      env.online = false;
      env.status = { state: 'offline', online: false, pendingChanges: 2, pendingUploads: 0, needsAttention: 0, lastSyncedAt: null };

      expect(() => render(<SettingsPage />)).not.toThrow();

      expect(requests()).toEqual([]);
      for (const section of SECTIONS) expect(screen.getByTestId(section)).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(toast.error).not.toHaveBeenCalled();
      expect(screen.getByTestId('sync-pending-changes')).toHaveTextContent('2 changes');
      // Online-only actions are disabled, each with its explanation.
      expect(screen.getByTestId('blocklist-add')).toBeDisabled();
      expect(screen.getByTestId('reset-stats-button')).toBeDisabled();
      expect(screen.getAllByTestId('offline-notice')).toHaveLength(2);
      // What does not need the network still works.
      expect(screen.getByTestId('theme-dark')).toBeEnabled();
    });

    it('contains a section that throws while rendering, and lets it be retried', async () => {
      const user = userEvent.setup();
      env.syncStatusThrows = true;

      expect(() => render(<SettingsPage />)).not.toThrow();

      const offline = within(screen.getByTestId('settings-offline-section'));
      expect(offline.getByTestId('settings-section-error')).toHaveTextContent('This section could not be shown.');
      // The heading stays, and so does everything else on the page.
      expect(offline.getByRole('heading', { name: 'App & offline study' })).toBeInTheDocument();
      expect(screen.getByTestId('theme-light')).toBeInTheDocument();
      expect(screen.getByTestId('blocklist-section')).toBeInTheDocument();
      expect(screen.getByTestId('reset-stats-button')).toBeInTheDocument();
      expect(toast.error).not.toHaveBeenCalled();

      env.syncStatusThrows = false;
      await user.click(offline.getByRole('button', { name: 'Try again' }));

      expect(offline.getByTestId('add-shortcut-button')).toBeInTheDocument();
      expect(offline.queryByTestId('settings-section-error')).not.toBeInTheDocument();
    });
  });

  describe('requests', () => {
    it('opt out of the global error toast, every one of them', async () => {
      const user = userEvent.setup();
      env.api.get.mockResolvedValue({
        data: { success: true, blockedUsers: [{ id: 'entry-1', blockedUserId: 'user-1', email: 'alex@example.com' }] },
      });
      env.api.post.mockResolvedValue({ data: { success: true } });
      env.api.delete.mockResolvedValue({ data: { success: true } });
      render(<SettingsPage />);

      // Block, unblock and reset: everything this page can send.
      await screen.findByTestId('blocklist-row');
      await user.type(screen.getByTestId('blocklist-email-input'), 'sam@example.com');
      await user.click(screen.getByTestId('blocklist-add'));
      await waitFor(() => expect(env.api.post).toHaveBeenCalledWith('/user/blocklist', expect.anything(), expect.anything()));
      await waitFor(() => expect(screen.getByTestId('blocklist-add')).toBeEnabled());
      await user.click(screen.getAllByTestId('blocklist-remove')[0]);
      await user.click(screen.getByTestId('blocklist-remove-confirm'));
      await waitFor(() => expect(env.api.delete).toHaveBeenCalled());
      await user.click(screen.getByTestId('reset-stats-button'));
      await user.click(screen.getByTestId('reset-stats-confirm'));
      await waitFor(() => expect(env.api.post).toHaveBeenCalledWith('/user/reset-stats', undefined, expect.anything()));
      await waitFor(() => expect(env.api.get.mock.calls.some((call) => String(call[0]).startsWith('/stats/'))).toBe(true));

      const all = requests();
      expect(all.map(([method, url]) => `${method} ${url}`)).toEqual(
        expect.arrayContaining(['get /user/blocklist', 'post /user/blocklist', 'delete /user/blocklist/user-1', 'post /user/reset-stats']),
      );
      for (const [method, url, config] of all) {
        expect(config?.silent, `${method} ${url}`).toBe(true);
      }
    });
  });

  describe('resetting statistics', () => {
    it('asks first, resets, and closes the dialog', async () => {
      const user = userEvent.setup();
      env.api.post.mockResolvedValue({ data: { success: true } });
      render(<SettingsPage />);

      await user.click(screen.getByTestId('reset-stats-button'));
      const dialog = screen.getByRole('dialog', { name: 'Reset statistics?' });
      expect(env.api.post).not.toHaveBeenCalled();

      await user.click(within(dialog).getByTestId('reset-stats-confirm'));

      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(env.api.post).toHaveBeenCalledWith('/user/reset-stats', undefined, expect.objectContaining({ silent: true }));
      expect(toast.success).toHaveBeenCalledWith('Your statistics have been reset');
    });

    it('does nothing when cancelled', async () => {
      const user = userEvent.setup();
      render(<SettingsPage />);

      await user.click(screen.getByTestId('reset-stats-button'));
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(env.api.post).not.toHaveBeenCalled();
    });

    it('reports a failure inside the dialog and lets it be tried again', async () => {
      const user = userEvent.setup();
      env.api.post.mockRejectedValueOnce(httpError(500, { error: { message: 'Statistics could not be reset right now' } }));
      render(<SettingsPage />);

      await user.click(screen.getByTestId('reset-stats-button'));
      await user.click(screen.getByTestId('reset-stats-confirm'));

      expect(await screen.findByTestId('reset-stats-error')).toHaveTextContent('Statistics could not be reset right now');
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(toast.error).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();

      env.api.post.mockResolvedValue({ data: { success: true } });
      await user.click(screen.getByTestId('reset-stats-confirm'));

      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(toast.success).toHaveBeenCalledTimes(1);
    });

    it('still counts as done when the dashboard cannot be refreshed afterwards', async () => {
      const user = userEvent.setup();
      env.api.post.mockResolvedValue({ data: { success: true } });
      render(<SettingsPage />);
      await screen.findByTestId('blocklist-empty');
      env.api.get.mockRejectedValue(networkError());

      await user.click(screen.getByTestId('reset-stats-button'));
      await user.click(screen.getByTestId('reset-stats-confirm'));

      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(toast.success).toHaveBeenCalledWith('Your statistics have been reset');
      expect(toast.error).not.toHaveBeenCalled();
    });
  });
});
