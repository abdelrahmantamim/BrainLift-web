import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

const logout = vi.hoisted(() => vi.fn());

vi.mock('@/store/authStore', () => ({
  useAuthStore: (selector?: (state: { logout: typeof logout }) => unknown) => (selector ? selector({ logout }) : { logout }),
}));

import { Sidebar } from './Sidebar';
import { BottomNav } from './BottomNav';

const Where = () => <p data-testid="where">{useLocation().pathname}</p>;

function renderAt(path: string, ui: React.ReactNode) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      {ui}
      <Routes>
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('navigation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    logout.mockResolvedValue(undefined);
  });

  describe('Sidebar', () => {
    it('calls the chat route "Tutor"', () => {
      renderAt('/dashboard', <Sidebar isCollapsed={false} onToggle={vi.fn()} />);

      expect(screen.getByRole('link', { name: 'Tutor' })).toHaveAttribute('href', '/chat');
      expect(screen.queryByText(/AI Chat/i)).not.toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Chat' })).not.toBeInTheDocument();
    });

    it('marks the current page', () => {
      renderAt('/chat', <Sidebar isCollapsed={false} onToggle={vi.fn()} />);

      expect(screen.getByRole('link', { name: 'Tutor' })).toHaveAttribute('aria-current', 'page');
      expect(screen.getByRole('link', { name: 'Home' })).not.toHaveAttribute('aria-current');
    });

    it('keeps every link named when collapsed to icons', () => {
      renderAt('/dashboard', <Sidebar isCollapsed onToggle={vi.fn()} />);

      for (const name of ['Home', 'Tutor', 'Files', 'Flashcards', 'Quizzes', 'Profile', 'Settings']) {
        expect(screen.getByRole('link', { name })).toBeInTheDocument();
      }
      expect(screen.getByRole('button', { name: 'Logout' })).toBeInTheDocument();
      expect(screen.getByTestId('sidebar-toggle')).toHaveAttribute('aria-expanded', 'false');
    });

    it('toggles from its button', async () => {
      const user = userEvent.setup();
      const onToggle = vi.fn();
      renderAt('/dashboard', <Sidebar isCollapsed={false} onToggle={onToggle} />);

      await user.click(screen.getByRole('button', { name: 'Collapse navigation' }));

      expect(onToggle).toHaveBeenCalledTimes(1);
    });

    it('signs out through the auth store alone, after asking, and does no navigating of its own', async () => {
      const user = userEvent.setup();
      renderAt('/files', <Sidebar isCollapsed={false} onToggle={vi.fn()} />);

      await user.click(screen.getByRole('button', { name: /logout/i }));
      const dialog = screen.getByRole('dialog');
      expect(logout).not.toHaveBeenCalled();

      await user.click(within(dialog).getByRole('button', { name: /logout/i }));

      await waitFor(() => expect(logout).toHaveBeenCalledTimes(1));
      expect(logout).toHaveBeenCalledWith();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      // Leaving the page is the protected route's reaction to the session ending.
      expect(screen.getByTestId('where')).toHaveTextContent('/files');
    });

    it('does not sign out when the question is cancelled', async () => {
      const user = userEvent.setup();
      renderAt('/files', <Sidebar isCollapsed={false} onToggle={vi.fn()} />);

      await user.click(screen.getByRole('button', { name: /logout/i }));
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: /cancel/i }));

      expect(logout).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
  });

  describe('BottomNav', () => {
    it('calls the chat route "Tutor"', () => {
      renderAt('/dashboard', <BottomNav />);

      const nav = screen.getByRole('navigation', { name: 'Main' });
      expect(within(nav).getByRole('link', { name: 'Tutor' })).toHaveAttribute('href', '/chat');
      expect(within(nav).queryByText('Chat')).not.toBeInTheDocument();
      expect(within(nav).queryByText(/AI Chat/i)).not.toBeInTheDocument();
    });

    it('marks the current page', () => {
      renderAt('/chat', <BottomNav />);

      expect(screen.getByRole('link', { name: 'Tutor' })).toHaveAttribute('aria-current', 'page');
      expect(screen.getByRole('link', { name: 'Home' })).not.toHaveAttribute('aria-current');
    });
  });
});
