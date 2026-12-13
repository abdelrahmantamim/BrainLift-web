import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { OAuthButtons } from '../OAuthButtons';
import { authService } from '@/services/auth.service';
import type { OAuthProviders } from '@/services/auth.service';

const NONE: OAuthProviders = { google: false, apple: false, standIn: false };
const BOTH: OAuthProviders = { google: true, apple: true, standIn: false };

describe('Google / Apple buttons on a sign-in page opened without a connection', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('appear when the connection returns, without reloading the page', async () => {
    // Offline the lookup fails, which the service reports as "no providers".
    const getProviders = vi.spyOn(authService, 'getProviders').mockResolvedValue(NONE);
    render(<OAuthButtons />);
    await act(async () => {});
    expect(screen.queryByTestId('oauth-buttons')).toBeNull();

    getProviders.mockResolvedValue(BOTH);
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });

    expect(await screen.findByTestId('oauth-google')).toBeTruthy();
    expect(screen.getByTestId('oauth-apple')).toBeTruthy();
    expect(getProviders).toHaveBeenCalledTimes(2);
  });

  it('stop listening once the page is left', async () => {
    const getProviders = vi.spyOn(authService, 'getProviders').mockResolvedValue(NONE);
    const { unmount } = render(<OAuthButtons />);
    await act(async () => {});
    unmount();

    window.dispatchEvent(new Event('online'));
    expect(getProviders).toHaveBeenCalledTimes(1);
  });
});
