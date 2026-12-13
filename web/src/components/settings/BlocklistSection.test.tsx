import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import toast from 'react-hot-toast';

const env = vi.hoisted(() => ({
  online: true,
  api: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
}));

vi.mock('@/services/api', () => ({ default: env.api }));
vi.mock('@/sync', () => ({ useOnline: () => env.online }));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import { BlocklistSection } from './BlocklistSection';
import { normalizeBlockedUser, parseBlocklist } from './blocklist';

const ALEX = {
  id: 'entry-1',
  blockedUserId: 'user-alex',
  email: 'alex@example.com',
  name: 'Alex Rivera',
  avatarUrl: null,
  reason: 'Spam',
  blockedAt: '2026-03-04T10:00:00.000Z',
};
const SAM = {
  id: 'entry-2',
  blockedUserId: 'user-sam',
  email: 'sam@example.com',
  name: null,
  avatarUrl: null,
  reason: null,
  blockedAt: '2026-03-05T10:00:00.000Z',
};

const listOf = (...blockedUsers: unknown[]) => ({ data: { success: true, blockedUsers } });
const httpError = (status: number, data: unknown) => ({ isAxiosError: true, response: { status, data } });
const networkError = () => ({ isAxiosError: true, message: 'Network Error' });

/** A promise the test settles by hand, to look at the screen while a request is out. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const rows = () => screen.queryAllByTestId('blocklist-row');
const rowIds = () => rows().map((row) => row.getAttribute('data-user-id'));

async function renderLoaded(...blockedUsers: unknown[]) {
  env.api.get.mockResolvedValue(listOf(...blockedUsers));
  const view = render(<BlocklistSection />);
  await waitFor(() => expect(screen.queryByTestId('blocklist-loading')).not.toBeInTheDocument());
  return view;
}

describe('BlocklistSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    env.online = true;
    env.api.get.mockReset();
    env.api.post.mockReset();
    env.api.delete.mockReset();
  });

  describe('loading the list', () => {
    it('shows a loading state, then one row per blocked user', async () => {
      const request = deferred<unknown>();
      env.api.get.mockReturnValue(request.promise);
      render(<BlocklistSection />);

      expect(screen.getByTestId('blocklist-section')).toBeInTheDocument();
      expect(screen.getByTestId('blocklist-loading')).toBeInTheDocument();

      request.resolve(listOf(ALEX, SAM));

      await waitFor(() => expect(rows()).toHaveLength(2));
      expect(rowIds()).toEqual(['user-alex', 'user-sam']);
      const first = within(rows()[0]);
      expect(first.getByText('Alex Rivera')).toBeInTheDocument();
      expect(first.getByText('alex@example.com')).toBeInTheDocument();
      expect(first.getByText('Reason: Spam')).toBeInTheDocument();
      // No name: the email is the row's title, shown once.
      expect(within(rows()[1]).getAllByText('sam@example.com')).toHaveLength(1);
    });

    it('asks for the list without the global error toast', async () => {
      await renderLoaded();

      expect(env.api.get).toHaveBeenCalledTimes(1);
      expect(env.api.get).toHaveBeenCalledWith('/user/blocklist', expect.objectContaining({ silent: true }));
    });

    it('says so when nobody is blocked', async () => {
      await renderLoaded();

      expect(screen.getByTestId('blocklist-empty')).toHaveTextContent(/haven.t blocked anyone/i);
      expect(rows()).toHaveLength(0);
    });

    it('shows an inline error with a retry that loads the list', async () => {
      const user = userEvent.setup();
      env.api.get.mockRejectedValueOnce(httpError(500, { error: 'Failed to fetch blocklist' }));
      render(<BlocklistSection />);

      const error = await screen.findByTestId('blocklist-error');
      expect(error).toHaveAttribute('role', 'alert');
      expect(error).toHaveTextContent('Failed to fetch blocklist');
      expect(screen.queryByTestId('blocklist-empty')).not.toBeInTheDocument();
      expect(toast.error).not.toHaveBeenCalled();
      // One failed request, not a retry loop.
      expect(env.api.get).toHaveBeenCalledTimes(1);

      env.api.get.mockResolvedValueOnce(listOf(ALEX));
      await user.click(screen.getByTestId('blocklist-retry'));

      await waitFor(() => expect(rows()).toHaveLength(1));
      expect(screen.queryByTestId('blocklist-error')).not.toBeInTheDocument();
    });

    it('describes a request that got no answer as a connection problem', async () => {
      env.api.get.mockRejectedValueOnce(networkError());
      render(<BlocklistSection />);

      expect(await screen.findByTestId('blocklist-error')).toHaveTextContent(/could not reach the server/i);
    });

    it.each([
      ['no body', undefined],
      ['null', null],
      ['a string', 'Internal Server Error'],
      ['no list', { success: true }],
      ['a list that is not an array', { success: true, blockedUsers: 'none' }],
    ])('does not throw on an unexpected response (%s)', async (_label, data) => {
      env.api.get.mockResolvedValue({ data });

      expect(() => render(<BlocklistSection />)).not.toThrow();

      expect(await screen.findByTestId('blocklist-empty')).toBeInTheDocument();
    });

    it('tolerates null fields, the legacy nested shape and broken rows', async () => {
      await renderLoaded(
        { id: 'entry-3', blockedUserId: 'user-gone', email: null, name: null, avatarUrl: null, reason: null, blockedAt: null },
        {
          id: 'entry-4',
          blocked_user_id: 'user-legacy',
          blocked_at: '2026-01-02T00:00:00.000Z',
          reason: 'Old row',
          blocked_user: { id: 'user-legacy', email: 'legacy@example.com', full_name: 'Legacy Shape', avatar_url: null },
        },
        null,
        'not a row',
        { reason: 'no ids at all' },
      );

      expect(rowIds()).toEqual(['user-gone', 'user-legacy']);
      expect(within(rows()[0]).getByText('Unknown user')).toBeInTheDocument();
      expect(within(rows()[0]).getByText('Blocked')).toBeInTheDocument();
      expect(within(rows()[1]).getByText('Legacy Shape')).toBeInTheDocument();
      expect(within(rows()[1]).getByText('legacy@example.com')).toBeInTheDocument();
    });
  });

  describe('blocking a user', () => {
    it('shows the row at once, sends the email and reason, then refreshes the list', async () => {
      const user = userEvent.setup();
      await renderLoaded(SAM);
      const request = deferred<unknown>();
      env.api.post.mockReturnValue(request.promise);

      await user.type(screen.getByTestId('blocklist-email-input'), '  Alex@Example.com ');
      await user.type(screen.getByTestId('blocklist-reason-input'), ' Spam ');
      await user.click(screen.getByTestId('blocklist-add'));

      // Optimistic: on screen before the server has answered.
      expect(rows()).toHaveLength(2);
      expect(rows()[0]).toHaveAttribute('data-pending', 'true');
      expect(within(rows()[0]).getByText('alex@example.com')).toBeInTheDocument();
      expect(within(rows()[0]).queryByTestId('blocklist-remove')).not.toBeInTheDocument();
      expect(screen.getByTestId('blocklist-add')).toBeDisabled();
      expect(env.api.post).toHaveBeenCalledWith(
        '/user/blocklist',
        { userEmail: 'alex@example.com', reason: 'Spam' },
        expect.objectContaining({ silent: true }),
      );

      env.api.get.mockResolvedValue(listOf(ALEX, SAM));
      request.resolve({ data: { success: true } });

      await waitFor(() => expect(rowIds()).toEqual(['user-alex', 'user-sam']));
      expect(rows()[0]).not.toHaveAttribute('data-pending');
      expect(env.api.get).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('blocklist-email-input')).toHaveValue('');
      expect(screen.getByTestId('blocklist-reason-input')).toHaveValue('');
      expect(toast.success).toHaveBeenCalledWith('User blocked');
    });

    it('leaves the reason out of the request when none is given', async () => {
      const user = userEvent.setup();
      await renderLoaded();
      env.api.post.mockResolvedValue({ data: { success: true } });

      await user.type(screen.getByTestId('blocklist-email-input'), 'alex@example.com{Enter}');

      await waitFor(() => expect(env.api.post).toHaveBeenCalledTimes(1));
      expect(env.api.post.mock.calls[0][1]).toEqual({ userEmail: 'alex@example.com' });
    });

    it.each([
      ['nothing', '', /enter the email address/i],
      ['no @', 'alex.example.com', /valid email address/i],
      ['no domain', 'alex@', /valid email address/i],
      ['a space inside', 'alex rivera@example.com', /valid email address/i],
    ])('rejects %s before asking the server', async (_label, value, message) => {
      const user = userEvent.setup();
      await renderLoaded();

      if (value) await user.type(screen.getByTestId('blocklist-email-input'), value);
      await user.click(screen.getByTestId('blocklist-add'));

      const error = screen.getByTestId('blocklist-form-error');
      expect(error).toHaveAttribute('role', 'alert');
      expect(error).toHaveTextContent(message);
      expect(screen.getByTestId('blocklist-email-input')).toHaveAttribute('aria-invalid', 'true');
      expect(env.api.post).not.toHaveBeenCalled();
      expect(rows()).toHaveLength(0);
    });

    it('clears the validation message as soon as the email is edited', async () => {
      const user = userEvent.setup();
      await renderLoaded();
      await user.click(screen.getByTestId('blocklist-add'));
      expect(screen.getByTestId('blocklist-form-error')).toBeInTheDocument();

      await user.type(screen.getByTestId('blocklist-email-input'), 'a');

      expect(screen.queryByTestId('blocklist-form-error')).not.toBeInTheDocument();
    });

    it('does not ask the server about someone already in the list', async () => {
      const user = userEvent.setup();
      await renderLoaded(ALEX);

      await user.type(screen.getByTestId('blocklist-email-input'), 'ALEX@example.com');
      await user.click(screen.getByTestId('blocklist-add'));

      expect(screen.getByTestId('blocklist-form-error')).toHaveTextContent('This user is already blocked.');
      expect(env.api.post).not.toHaveBeenCalled();
      expect(rows()).toHaveLength(1);
    });

    it.each([
      ['an unknown user (404)', 404, { error: 'User not found' }, 'User not found'],
      ['yourself (400)', 400, { error: 'You cannot block yourself' }, 'You cannot block yourself'],
      ['someone already blocked (409)', 409, { error: 'User is already blocked' }, 'User is already blocked'],
      ['an error sent as { message } (409)', 409, { error: { message: 'User is already blocked', code: 'CONFLICT' } }, 'User is already blocked'],
      ['an error sent as a top-level message (400)', 400, { success: false, message: 'Email is required' }, 'Email is required'],
    ])("shows the server's message for %s and takes the row back out", async (_label, status, body, message) => {
      const user = userEvent.setup();
      await renderLoaded(SAM);
      const request = deferred<unknown>();
      env.api.post.mockReturnValue(request.promise);

      await user.type(screen.getByTestId('blocklist-email-input'), 'someone@example.com');
      await user.type(screen.getByTestId('blocklist-reason-input'), 'Keeps sending decks');
      await user.click(screen.getByTestId('blocklist-add'));
      expect(rows()).toHaveLength(2);

      request.reject(httpError(status, body));

      expect(await screen.findByTestId('blocklist-form-error')).toHaveTextContent(message);
      // Rolled back to exactly what was there, and what was typed is kept for a correction.
      expect(rowIds()).toEqual(['user-sam']);
      expect(screen.getByTestId('blocklist-email-input')).toHaveValue('someone@example.com');
      expect(screen.getByTestId('blocklist-reason-input')).toHaveValue('Keeps sending decks');
      expect(screen.getByTestId('blocklist-add')).toBeEnabled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
      // A refused block changes nothing, so there is nothing to reload.
      expect(env.api.get).toHaveBeenCalledTimes(1);
    });

    it('falls back to its own wording when the server explains nothing', async () => {
      const user = userEvent.setup();
      await renderLoaded();
      env.api.post.mockRejectedValue(httpError(500, null));

      await user.type(screen.getByTestId('blocklist-email-input'), 'someone@example.com');
      await user.click(screen.getByTestId('blocklist-add'));

      expect(await screen.findByTestId('blocklist-form-error')).toHaveTextContent(/could not be blocked/i);
      expect(screen.getByTestId('blocklist-empty')).toBeInTheDocument();
    });

    it('rolls back when the request never reaches the server', async () => {
      const user = userEvent.setup();
      await renderLoaded(SAM);
      env.api.post.mockRejectedValue(networkError());

      await user.type(screen.getByTestId('blocklist-email-input'), 'someone@example.com');
      await user.click(screen.getByTestId('blocklist-add'));

      expect(await screen.findByTestId('blocklist-form-error')).toHaveTextContent(/could not reach the server/i);
      expect(rowIds()).toEqual(['user-sam']);
    });

    it('keeps the confirmed row when only the refresh afterwards fails', async () => {
      const user = userEvent.setup();
      await renderLoaded();
      env.api.post.mockResolvedValue({ data: { success: true } });
      env.api.get.mockRejectedValue(networkError());

      await user.type(screen.getByTestId('blocklist-email-input'), 'alex@example.com');
      await user.click(screen.getByTestId('blocklist-add'));

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('User blocked'));
      await waitFor(() => expect(env.api.get).toHaveBeenCalledTimes(2));
      expect(rows()).toHaveLength(1);
      expect(screen.queryByTestId('blocklist-error')).not.toBeInTheDocument();
      expect(screen.queryByTestId('blocklist-form-error')).not.toBeInTheDocument();
    });
  });

  describe('unblocking a user', () => {
    it('asks first, and does nothing when the question is cancelled', async () => {
      const user = userEvent.setup();
      await renderLoaded(ALEX, SAM);

      await user.click(within(rows()[0]).getByTestId('blocklist-remove'));

      expect(within(rows()[0]).getByTestId('blocklist-remove-confirm')).toHaveFocus();
      expect(within(rows()[0]).getByRole('group', { name: 'Unblock Alex Rivera?' })).toBeInTheDocument();
      // Only the row that was asked about changes.
      expect(within(rows()[1]).getByTestId('blocklist-remove')).toBeInTheDocument();
      expect(env.api.delete).not.toHaveBeenCalled();

      await user.click(screen.getByTestId('blocklist-remove-cancel'));

      expect(screen.queryByTestId('blocklist-remove-confirm')).not.toBeInTheDocument();
      expect(rowIds()).toEqual(['user-alex', 'user-sam']);
      expect(env.api.delete).not.toHaveBeenCalled();
    });

    it('removes the row at once, deletes by blocked user id, then refreshes the list', async () => {
      const user = userEvent.setup();
      await renderLoaded(ALEX, SAM);
      const request = deferred<unknown>();
      env.api.delete.mockReturnValue(request.promise);

      await user.click(within(rows()[0]).getByTestId('blocklist-remove'));
      await user.click(screen.getByTestId('blocklist-remove-confirm'));

      // Optimistic: gone before the server has answered.
      expect(rowIds()).toEqual(['user-sam']);
      expect(env.api.delete).toHaveBeenCalledWith('/user/blocklist/user-alex', expect.objectContaining({ silent: true }));
      // One removal at a time.
      expect(within(rows()[0]).getByTestId('blocklist-remove')).toBeDisabled();

      env.api.get.mockResolvedValue(listOf(SAM));
      request.resolve({ data: { success: true } });

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('User unblocked'));
      await waitFor(() => expect(env.api.get).toHaveBeenCalledTimes(2));
      expect(rowIds()).toEqual(['user-sam']);
      await waitFor(() => expect(within(rows()[0]).getByTestId('blocklist-remove')).toBeEnabled());
    });

    it('shows the empty state after the last user is unblocked', async () => {
      const user = userEvent.setup();
      await renderLoaded(ALEX);
      env.api.delete.mockResolvedValue({ data: { success: true } });
      env.api.get.mockResolvedValue(listOf());

      await user.click(screen.getByTestId('blocklist-remove'));
      await user.click(screen.getByTestId('blocklist-remove-confirm'));

      expect(await screen.findByTestId('blocklist-empty')).toBeInTheDocument();
    });

    it('puts the row back where it was when the server refuses', async () => {
      const user = userEvent.setup();
      await renderLoaded(ALEX, SAM);
      env.api.delete.mockRejectedValue(httpError(500, { error: 'Failed to unblock user' }));

      await user.click(within(rows()[1]).getByTestId('blocklist-remove'));
      await user.click(screen.getByTestId('blocklist-remove-confirm'));

      const error = await screen.findByTestId('blocklist-action-error');
      expect(error).toHaveAttribute('role', 'alert');
      expect(error).toHaveTextContent('Failed to unblock user');
      expect(rowIds()).toEqual(['user-alex', 'user-sam']);
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(within(rows()[1]).getByTestId('blocklist-remove')).toBeEnabled();
    });

    it('puts the first row back in first place when the connection fails', async () => {
      const user = userEvent.setup();
      await renderLoaded(ALEX, SAM);
      env.api.delete.mockRejectedValue(networkError());

      await user.click(within(rows()[0]).getByTestId('blocklist-remove'));
      await user.click(screen.getByTestId('blocklist-remove-confirm'));

      expect(await screen.findByTestId('blocklist-action-error')).toHaveTextContent(/could not reach the server/i);
      expect(rowIds()).toEqual(['user-alex', 'user-sam']);
    });

    it('treats "not found" as already unblocked: the row stays gone and no error is shown', async () => {
      const user = userEvent.setup();
      await renderLoaded(ALEX, SAM);
      env.api.delete.mockRejectedValue(httpError(404, { error: 'Blocked user not found' }));
      env.api.get.mockResolvedValue(listOf(SAM));

      await user.click(within(rows()[0]).getByTestId('blocklist-remove'));
      await user.click(screen.getByTestId('blocklist-remove-confirm'));

      await waitFor(() => expect(env.api.get).toHaveBeenCalledTimes(2));
      expect(rowIds()).toEqual(['user-sam']);
      expect(screen.queryByTestId('blocklist-action-error')).not.toBeInTheDocument();
    });

    it('clears an earlier unblock error when another attempt starts', async () => {
      const user = userEvent.setup();
      await renderLoaded(ALEX);
      env.api.delete.mockRejectedValueOnce(httpError(500, { error: 'Failed to unblock user' }));

      await user.click(screen.getByTestId('blocklist-remove'));
      await user.click(screen.getByTestId('blocklist-remove-confirm'));
      expect(await screen.findByTestId('blocklist-action-error')).toBeInTheDocument();

      await user.click(screen.getByTestId('blocklist-remove'));

      expect(screen.queryByTestId('blocklist-action-error')).not.toBeInTheDocument();
    });
  });

  describe('offline', () => {
    it('requests nothing, disables the form and explains why', () => {
      env.online = false;

      expect(() => render(<BlocklistSection />)).not.toThrow();

      expect(env.api.get).not.toHaveBeenCalled();
      expect(screen.getByTestId('blocklist-email-input')).toBeDisabled();
      expect(screen.getByTestId('blocklist-reason-input')).toBeDisabled();
      expect(screen.getByTestId('blocklist-add')).toBeDisabled();
      expect(screen.getByTestId('offline-notice')).toHaveTextContent(/blocking and unblocking users needs a connection/i);
      expect(screen.getByTestId('blocklist-unavailable')).toBeInTheDocument();
      expect(screen.queryByTestId('blocklist-error')).not.toBeInTheDocument();
      expect(screen.queryByTestId('blocklist-empty')).not.toBeInTheDocument();
    });

    it('keeps the loaded list readable but not editable when the connection drops', async () => {
      const view = await renderLoaded(ALEX, SAM);

      env.online = false;
      view.rerender(<BlocklistSection />);

      expect(rowIds()).toEqual(['user-alex', 'user-sam']);
      for (const button of screen.getAllByTestId('blocklist-remove')) expect(button).toBeDisabled();
      expect(screen.getByTestId('blocklist-add')).toBeDisabled();
      expect(screen.getByTestId('offline-notice')).toBeInTheDocument();
      expect(env.api.get).toHaveBeenCalledTimes(1);
    });

    it('loads the list when the connection returns', async () => {
      env.online = false;
      const view = render(<BlocklistSection />);
      expect(env.api.get).not.toHaveBeenCalled();

      env.api.get.mockResolvedValue(listOf(ALEX));
      env.online = true;
      view.rerender(<BlocklistSection />);

      await waitFor(() => expect(rowIds()).toEqual(['user-alex']));
      expect(screen.queryByTestId('offline-notice')).not.toBeInTheDocument();
      expect(screen.getByTestId('blocklist-add')).toBeEnabled();
    });

    it('retries a failed load by itself when the connection returns', async () => {
      env.api.get.mockRejectedValueOnce(networkError());
      const view = render(<BlocklistSection />);
      expect(await screen.findByTestId('blocklist-error')).toBeInTheDocument();

      env.online = false;
      view.rerender(<BlocklistSection />);
      expect(screen.getByTestId('blocklist-retry')).toBeDisabled();

      env.api.get.mockResolvedValue(listOf(ALEX));
      env.online = true;
      view.rerender(<BlocklistSection />);

      await waitFor(() => expect(rowIds()).toEqual(['user-alex']));
    });
  });

  it('does not let a slow first load overwrite a newer list', async () => {
    const user = userEvent.setup();
    const first = deferred<unknown>();
    env.api.get.mockReturnValueOnce(first.promise);
    env.api.post.mockResolvedValue({ data: { success: true } });
    render(<BlocklistSection />);

    // The student blocks someone while the first load is still out.
    env.api.get.mockResolvedValueOnce(listOf(ALEX));
    await user.type(screen.getByTestId('blocklist-email-input'), 'alex@example.com');
    await user.click(screen.getByTestId('blocklist-add'));
    await waitFor(() => expect(rowIds()).toEqual(['user-alex']));

    first.resolve(listOf());

    await waitFor(() => expect(env.api.get).toHaveBeenCalledTimes(2));
    expect(rowIds()).toEqual(['user-alex']);
  });

  it('does not update anything after the page has been left', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const request = deferred<unknown>();
    env.api.get.mockReturnValue(request.promise);
    const view = render(<BlocklistSection />);

    view.unmount();
    request.reject(networkError());
    await Promise.resolve();

    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

describe('blocklist rows', () => {
  it('reads the contract shape as is', () => {
    expect(normalizeBlockedUser(ALEX)).toEqual(ALEX);
  });

  it('prefers the flat fields over the legacy nested ones', () => {
    expect(
      normalizeBlockedUser({
        id: 'entry-9',
        blockedUserId: 'user-flat',
        email: 'flat@example.com',
        name: 'Flat Name',
        blocked_user: { id: 'user-nested', email: 'nested@example.com', full_name: 'Nested Name' },
      }),
    ).toMatchObject({ blockedUserId: 'user-flat', email: 'flat@example.com', name: 'Flat Name' });
  });

  it('uses the blocked user id as the row id when the entry has none', () => {
    expect(normalizeBlockedUser({ blockedUserId: 'user-only' })).toMatchObject({ id: 'user-only', blockedUserId: 'user-only' });
  });

  it('drops what it cannot unblock', () => {
    expect(normalizeBlockedUser({ id: 'entry-without-user' })).toBeNull();
    expect(normalizeBlockedUser(null)).toBeNull();
    expect(normalizeBlockedUser(42)).toBeNull();
    expect(parseBlocklist({ blockedUsers: [ALEX, { id: 'entry-without-user' }, undefined] })).toEqual([ALEX]);
    expect(parseBlocklist(undefined)).toEqual([]);
  });
});
