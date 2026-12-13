import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { NotificationBell } from './NotificationBell';

const history = vi.fn();

vi.mock('@/services/notification.service', () => ({
  notificationService: {
    checkPermission: vi.fn().mockResolvedValue('default'),
    getNotificationHistory: (...args: unknown[]) => history(...args),
    requestPermission: vi.fn(),
    markAsRead: vi.fn(),
    markAllAsRead: vi.fn(),
  },
}));

describe('NotificationBell: a refresh that fails', () => {
  let logged: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    history.mockReset();
    logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    logged.mockRestore();
  });

  it.each([
    ['there is no connection', {}],
    ['the session has ended', { response: { status: 401 } }],
    ['the plan has no web access', { response: { status: 402 } }],
  ])('says nothing in the console when %s', async (_name, error) => {
    history.mockRejectedValue(error);
    render(<NotificationBell />);
    await waitFor(() => expect(history).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(logged).not.toHaveBeenCalled());
  });

  it('logs one short line, without the request, for a failure nobody expects', async () => {
    history.mockRejectedValue({ response: { status: 500 }, config: { headers: { Authorization: 'Bearer secret' } } });
    render(<NotificationBell />);
    await waitFor(() => expect(logged).toHaveBeenCalledTimes(1));
    expect(logged).toHaveBeenCalledWith('Failed to load notifications (HTTP 500)');
  });
});
