import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const env = vi.hoisted(() => ({
  install: {
    canPrompt: false,
    installed: false,
    platform: 'desktop-chromium' as string,
    prompt: vi.fn(),
  },
  status: {
    state: 'saved',
    online: true,
    pendingChanges: 0,
    pendingUploads: 0,
    needsAttention: 0,
    lastSyncedAt: null,
  } as Record<string, unknown> | undefined,
}));

vi.mock('@/hooks/useInstallPrompt', () => ({ useInstallPrompt: () => env.install }));
vi.mock('@/sync', () => ({ useSyncStatus: () => env.status }));

import { OfflineStudySection } from './OfflineStudySection';

const instructions = () => screen.getByTestId('add-shortcut-instructions');

describe('OfflineStudySection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(env.install, { canPrompt: false, installed: false, platform: 'desktop-chromium' });
    env.install.prompt.mockResolvedValue('accepted');
    env.status = { state: 'saved', online: true, pendingChanges: 0, pendingUploads: 0, needsAttention: 0, lastSyncedAt: null };
  });

  describe('web-app shortcut', () => {
    it('is called "Add web-app shortcut"', () => {
      render(<OfflineStudySection />);

      expect(screen.getByTestId('add-shortcut-button')).toHaveTextContent('Add web-app shortcut');
    });

    it("opens the browser's own prompt when there is one, without manual steps", async () => {
      const user = userEvent.setup();
      env.install.canPrompt = true;
      render(<OfflineStudySection />);

      expect(screen.queryByTestId('add-shortcut-instructions')).not.toBeInTheDocument();
      await user.click(screen.getByTestId('add-shortcut-button'));

      expect(env.install.prompt).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.getByTestId('add-shortcut-button')).toBeEnabled());
      expect(screen.queryByTestId('add-shortcut-dismissed')).not.toBeInTheDocument();
    });

    it('says nothing was added when the prompt is dismissed', async () => {
      const user = userEvent.setup();
      env.install.canPrompt = true;
      env.install.prompt.mockResolvedValue('dismissed');
      render(<OfflineStudySection />);

      await user.click(screen.getByTestId('add-shortcut-button'));

      expect(await screen.findByTestId('add-shortcut-dismissed')).toHaveTextContent(/no shortcut was added/i);
    });

    it.each([
      ['reports it is unavailable', () => Promise.resolve('unavailable')],
      ['throws', () => Promise.reject(new Error('prompt() already used'))],
    ])('falls back to the manual steps when the prompt %s', async (_label, outcome) => {
      const user = userEvent.setup();
      env.install.canPrompt = true;
      env.install.prompt.mockImplementation(outcome);
      render(<OfflineStudySection />);

      await user.click(screen.getByTestId('add-shortcut-button'));

      expect(await screen.findByTestId('add-shortcut-instructions')).toBeInTheDocument();
      expect(screen.getByTestId('add-shortcut-button')).toBeEnabled();
    });

    it('shows the manual steps up front when the browser offers no prompt, and the button points at them', async () => {
      const user = userEvent.setup();
      render(<OfflineStudySection />);

      expect(instructions()).toBeVisible();
      expect(screen.getByTestId('add-shortcut-button')).toHaveAttribute('aria-describedby', 'add-shortcut-instructions');

      await user.click(screen.getByTestId('add-shortcut-button'));

      expect(env.install.prompt).not.toHaveBeenCalled();
      expect(instructions()).toHaveFocus();
    });

    it.each([
      ['ios', [/share/i, /add to home screen/i]],
      ['android', [/menu/i, /add to home screen/i]],
      ['desktop-chromium', [/install icon/i, /address bar/i, /save and share/i, /create shortcut/i]],
      ['desktop-safari', [/file menu/i, /add to dock/i]],
      ['firefox', [/no option to add a web app/i, /bookmark/i]],
      ['other', [/browser menu/i, /bookmark/i]],
    ] as const)('gives the steps for %s', (platform, phrases) => {
      env.install.platform = platform;
      render(<OfflineStudySection />);

      expect(instructions()).toHaveAttribute('data-platform', platform);
      for (const phrase of phrases) expect(instructions()).toHaveTextContent(phrase);
    });

    it('never calls the shortcut "Install app" itself', () => {
      // Android is left out on purpose: there the steps quote Chrome's own menu item of that name.
      for (const platform of ['ios', 'desktop-chromium', 'desktop-safari', 'firefox', 'other']) {
        env.install.platform = platform;
        const view = render(<OfflineStudySection />);
        expect(view.container.textContent).not.toMatch(/install app/i);
        view.unmount();
      }
      env.install.platform = 'android';
      render(<OfflineStudySection />);
      expect(screen.getByTestId('add-shortcut-button').textContent).not.toMatch(/install/i);
    });

    it('falls back to general steps for a platform it does not know', () => {
      env.install.platform = 'smart-fridge';

      expect(() => render(<OfflineStudySection />)).not.toThrow();

      expect(instructions()).toHaveTextContent(/browser menu/i);
    });

    it('says so when the shortcut is already there, and offers nothing to add', () => {
      env.install.installed = true;
      env.install.canPrompt = true;
      render(<OfflineStudySection />);

      expect(screen.getByTestId('add-shortcut-installed')).toHaveTextContent(/already added on this device/i);
      expect(screen.queryByTestId('add-shortcut-button')).not.toBeInTheDocument();
      expect(screen.queryByTestId('add-shortcut-instructions')).not.toBeInTheDocument();
    });
  });

  describe('offline study and sync status', () => {
    it('states what works offline and what needs a connection', () => {
      render(<OfflineStudySection />);

      const status = within(screen.getByTestId('offline-status'));
      expect(status.getByText(/works offline/i).closest('li')).toHaveTextContent(/flashcards.*quizzes/i);
      expect(status.getByText(/needs a connection/i).closest('li')).toHaveTextContent(/the tutor/i);
    });

    it('says in one sentence that sync is automatic, and has no control to run or switch it', () => {
      render(<OfflineStudySection />);

      expect(screen.getByTestId('sync-automatic-note')).toHaveTextContent(/^Sync is automatic: .*\.$/);
      const status = within(screen.getByTestId('offline-status'));
      expect(status.queryByRole('button')).not.toBeInTheDocument();
      expect(status.queryByRole('checkbox')).not.toBeInTheDocument();
      expect(status.queryByRole('switch')).not.toBeInTheDocument();
      // The only button in the whole section is the shortcut one.
      expect(screen.getAllByRole('button')).toHaveLength(1);
    });

    it('reports everything saved', () => {
      env.status = { ...env.status, lastSyncedAt: Date.now() - 5 * 60 * 1000 };
      render(<OfflineStudySection />);

      expect(screen.getByTestId('sync-state')).toHaveAttribute('data-state', 'saved');
      expect(screen.getByTestId('sync-state')).toHaveTextContent('All changes saved');
      expect(screen.getByTestId('sync-pending-changes')).toHaveTextContent('None');
      expect(screen.getByTestId('sync-pending-uploads')).toHaveTextContent('None');
      expect(screen.getByTestId('sync-last-synced')).toHaveTextContent(/5 minutes ago/);
      expect(screen.queryByTestId('sync-needs-attention')).not.toBeInTheDocument();
    });

    it('reports pending changes and queued uploads while offline', () => {
      env.status = { state: 'offline', online: false, pendingChanges: 3, pendingUploads: 1, needsAttention: 0, lastSyncedAt: null };
      render(<OfflineStudySection />);

      expect(screen.getByTestId('sync-state')).toHaveAttribute('data-state', 'offline');
      expect(screen.getByTestId('sync-state')).toHaveTextContent(/saved on this device/i);
      expect(screen.getByTestId('sync-pending-changes')).toHaveTextContent('3 changes');
      expect(screen.getByTestId('sync-pending-uploads')).toHaveTextContent('1 file');
      expect(screen.getByTestId('sync-last-synced')).toHaveTextContent('Not yet on this device');
    });

    it.each([
      ['saving', /saving/i],
      ['paused', /sign in again/i],
    ])('describes the %s state', (state, text) => {
      env.status = { ...env.status, state };
      render(<OfflineStudySection />);

      expect(screen.getByTestId('sync-state')).toHaveTextContent(text);
    });

    it('uses the singular for one of each', () => {
      env.status = { ...env.status, state: 'saving', pendingChanges: 1, pendingUploads: 2, needsAttention: 1 };
      render(<OfflineStudySection />);

      expect(screen.getByTestId('sync-pending-changes')).toHaveTextContent('1 change');
      expect(screen.getByTestId('sync-pending-uploads')).toHaveTextContent('2 files');
      expect(screen.getByTestId('sync-needs-attention')).toHaveTextContent(/1 change could not be saved.* is kept/i);
    });

    it.each([
      ['no status at all', undefined],
      ['an empty status', {}],
      ['nonsense values', { state: 'exploded', pendingChanges: -4, pendingUploads: Number.NaN, needsAttention: 'many', lastSyncedAt: 'yesterday' }],
    ])('does not throw on %s', (_label, status) => {
      env.status = status;

      expect(() => render(<OfflineStudySection />)).not.toThrow();

      expect(screen.getByTestId('sync-state')).toHaveTextContent('All changes saved');
      expect(screen.getByTestId('sync-pending-changes')).toHaveTextContent('None');
      expect(screen.getByTestId('sync-pending-uploads')).toHaveTextContent('None');
      expect(screen.getByTestId('sync-last-synced')).toHaveTextContent('Not yet on this device');
      expect(screen.queryByTestId('sync-needs-attention')).not.toBeInTheDocument();
    });
  });
});
