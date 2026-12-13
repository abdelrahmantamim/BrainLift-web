import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { resetInstallPromptForTests } from '@/hooks/useInstallPrompt';
import { Header } from './Header';
import { Layout } from './Layout';

vi.mock('@/sync', () => ({
  useSyncStatus: () => ({ state: 'offline', online: false, pendingChanges: 2, pendingUploads: 0, needsAttention: 5, lastSyncedAt: null }),
  useConflicts: () => [{ id: 'c1' }],
  useOnline: () => false,
}));
vi.mock('../notifications/NotificationBell', () => ({ NotificationBell: () => <span data-testid="bell" /> }));
vi.mock('../FeedbackForm', () => ({ FeedbackForm: () => null }));
vi.mock('./Sidebar', () => ({
  Sidebar: ({ isCollapsed, onToggle }: { isCollapsed: boolean; onToggle: () => void }) => (
    <button data-testid="sidebar" data-collapsed={String(isCollapsed)} onClick={onToggle}>
      sidebar
    </button>
  ),
}));
vi.mock('./BottomNav', () => ({ BottomNav: () => <nav data-testid="bottom-nav" /> }));
vi.mock('@/store/authStore', () => ({
  useAuthStore: (selector: (state: unknown) => unknown) => selector({ user: { name: 'Sam Example' } }),
}));
vi.mock('@/store/uiStore', () => ({
  useUIStore: () => ({ theme: 'light', resolvedTheme: 'light', toggleTheme: vi.fn() }),
}));

function setViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true });
}

const renderHeader = (props: Parameters<typeof Header>[0] = {}) =>
  render(
    <MemoryRouter>
      <Header {...props} />
    </MemoryRouter>,
  );

describe('Header', () => {
  beforeEach(() => resetInstallPromptForTests());
  afterEach(() => {
    cleanup();
    resetInstallPromptForTests();
  });

  it('shows the save state and nothing about conflicts or refused changes', () => {
    renderHeader();
    const status = screen.getByTestId('save-status');
    expect(status).toHaveAttribute('data-state', 'offline');
    expect(status).toHaveTextContent('Saved on this device');
    expect(screen.queryByTestId('conflict-banner')).toBeNull();
    expect(screen.getByRole('banner')).not.toHaveTextContent(/review|couldn.t be saved/i);
  });

  it('starts where the sidebar ends', () => {
    const { rerender } = renderHeader({ sidebarWidth: 'expanded' });
    const header = screen.getByRole('banner');
    expect(header.className).toContain('lg:left-64');

    rerender(
      <MemoryRouter>
        <Header sidebarWidth="collapsed" />
      </MemoryRouter>,
    );
    expect(header.className).toContain('lg:left-20');
    expect(header.className).not.toContain('lg:left-64');

    rerender(
      <MemoryRouter>
        <Header />
      </MemoryRouter>,
    );
    expect(header.className).toContain('left-0');
    expect(header.className).not.toMatch(/lg:left-/);
  });

  it('labels its icon buttons', () => {
    renderHeader({ showMenuButton: true });
    expect(screen.getByRole('button', { name: 'Open menu' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Theme: Light/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send feedback' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Profile: Sam Example' })).toHaveAttribute('href', '/profile');
  });

  it('keeps the header free of install prompts (that lives in Settings)', () => {
    renderHeader();
    const event = new Event('beforeinstallprompt', { cancelable: true });
    act(() => {
      window.dispatchEvent(event);
    });
    expect(screen.queryByTestId('install-app')).toBeNull();
    expect(screen.queryByRole('button', { name: /install/i })).toBeNull();
  });
});

describe('Layout', () => {
  const renderLayout = () =>
    render(
      <MemoryRouter>
        <Layout />
      </MemoryRouter>,
    );

  afterEach(() => setViewportWidth(1024));

  it('moves the header with the sidebar when it collapses and expands', () => {
    setViewportWidth(1440);
    renderLayout();
    const header = screen.getByRole('banner');
    expect(screen.getByTestId('sidebar')).toHaveAttribute('data-collapsed', 'false');
    expect(header.className).toContain('lg:left-64');

    act(() => screen.getByTestId('sidebar').click());
    expect(screen.getByTestId('sidebar')).toHaveAttribute('data-collapsed', 'true');
    expect(header.className).toContain('lg:left-20');
    expect(header.className).not.toContain('lg:left-64');

    act(() => screen.getByTestId('sidebar').click());
    expect(header.className).toContain('lg:left-64');
  });

  it('gives the header the full width on a phone, from the first paint', () => {
    setViewportWidth(360);
    renderLayout();
    expect(screen.queryByTestId('sidebar')).toBeNull();
    expect(screen.getByTestId('bottom-nav')).toBeInTheDocument();
    expect(screen.getByRole('banner').className).not.toMatch(/lg:left-/);
    expect(screen.getByRole('button', { name: 'Open menu' })).toBeInTheDocument();
  });
});
