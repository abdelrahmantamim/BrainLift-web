import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

type TestUser = {
  id: string;
  email: string;
  name: string;
  username?: string;
  createdAt?: string;
  studentType?: string;
  student_type?: string;
};

const env = vi.hoisted(() => ({
  user: null as unknown,
  updateProfile: vi.fn(),
  logout: vi.fn(),
  fetchDashboardData: vi.fn(),
  getAchievements: vi.fn(),
}));

vi.mock('@/store/authStore', () => ({
  useAuthStore: () => ({ user: env.user, updateProfile: env.updateProfile, logout: env.logout }),
}));
vi.mock('@/store/dashboardStore', () => ({
  useDashboardStore: () => ({ dashboardData: null, fetchDashboardData: env.fetchDashboardData }),
}));
vi.mock('@/services/auth.service', () => ({
  authService: {
    changePassword: vi.fn(),
    uploadAvatar: vi.fn(),
    uploadChatBackground: vi.fn(),
    removeChatBackground: vi.fn(),
    getCurrentUser: vi.fn(),
  },
}));
vi.mock('@/services/xp.service', () => ({ xpService: { getAchievements: env.getAchievements } }));
vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import { ProfilePage } from './ProfilePage';

const BASE: TestUser = { id: 'user-1', email: 'jordan@example.com', name: 'Jordan', username: 'jordan', createdAt: '2026-01-15T00:00:00.000Z' };

const Where = () => <p data-testid="where">{useLocation().pathname}</p>;

async function renderProfile(user: TestUser) {
  env.user = user;
  const view = render(
    <MemoryRouter initialEntries={['/profile']}>
      <ProfilePage />
      <Routes>
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
  // Let the achievements request settle so its state update lands inside act().
  await act(async () => {});
  expect(env.getAchievements).toHaveBeenCalled();
  return view;
}

const studentType = () => screen.getByLabelText('Student Type') as HTMLSelectElement;

describe('ProfilePage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    env.updateProfile.mockResolvedValue(undefined);
    env.logout.mockResolvedValue(undefined);
    env.getAchievements.mockResolvedValue({ unlocked: [], available: [], totalUnlocked: 0, totalAvailable: 0 });
  });

  describe('student type', () => {
    it('uses the shared Select', async () => {
      await renderProfile({ ...BASE, studentType: 'college' });

      expect(studentType().tagName).toBe('SELECT');
      expect(studentType()).toHaveAttribute('data-testid', 'profile-student-type');
      expect(Array.from(studentType().options).map((option) => option.textContent)).toEqual([
        'Elementary',
        'Middle School',
        'High School',
        'College',
        'Adult Learner',
      ]);
      // One select on the page, and it is this one.
      expect(document.querySelectorAll('select')).toHaveLength(1);
    });

    it('reads the level from studentType', async () => {
      await renderProfile({ ...BASE, studentType: 'college' });

      expect(studentType()).toHaveValue('college');
    });

    it('falls back to student_type when studentType is missing', async () => {
      await renderProfile({ ...BASE, student_type: 'middle_school' });

      expect(studentType()).toHaveValue('middle_school');
    });

    it('prefers studentType when both are present', async () => {
      await renderProfile({ ...BASE, studentType: 'adult', student_type: 'elementary' });

      expect(studentType()).toHaveValue('adult');
    });

    it('shows a level it does not know rather than silently picking another', async () => {
      await renderProfile({ ...BASE, studentType: 'graduate' });

      expect(studentType()).toHaveValue('graduate');
    });

    it('defaults to high school when the account has none', async () => {
      await renderProfile(BASE);

      expect(studentType()).toHaveValue('high_school');
    });

    it('can only be changed while editing, and is saved with the profile', async () => {
      const user = userEvent.setup();
      await renderProfile({ ...BASE, studentType: 'college' });
      expect(studentType()).toBeDisabled();

      await user.click(screen.getByRole('button', { name: 'Edit Profile' }));
      expect(studentType()).toBeEnabled();
      await user.selectOptions(studentType(), 'Adult Learner');
      await user.click(screen.getByRole('button', { name: 'Save Changes' }));

      await waitFor(() => expect(env.updateProfile).toHaveBeenCalledTimes(1));
      expect(env.updateProfile).toHaveBeenCalledWith(expect.objectContaining({ name: 'Jordan', studentType: 'adult' }));
    });

    it('goes back to the saved level when editing is cancelled', async () => {
      const user = userEvent.setup();
      await renderProfile({ ...BASE, student_type: 'middle_school' });

      await user.click(screen.getByRole('button', { name: 'Edit Profile' }));
      await user.selectOptions(studentType(), 'College');
      expect(studentType()).toHaveValue('college');
      await user.click(screen.getByRole('button', { name: 'Cancel' }));

      expect(studentType()).toHaveValue('middle_school');
      expect(studentType()).toBeDisabled();
      expect(env.updateProfile).not.toHaveBeenCalled();
    });
  });

  describe('signing out', () => {
    it('goes through the auth store alone, after asking, and does no navigating of its own', async () => {
      const user = userEvent.setup();
      await renderProfile({ ...BASE, studentType: 'college' });

      await user.click(screen.getByRole('button', { name: /logout/i }));
      const dialog = screen.getByRole('dialog', { name: 'Confirm Logout' });
      expect(env.logout).not.toHaveBeenCalled();

      await user.click(within(dialog).getByRole('button', { name: 'Logout' }));

      await waitFor(() => expect(env.logout).toHaveBeenCalledTimes(1));
      expect(env.logout).toHaveBeenCalledWith();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      // Leaving the page is the protected route's reaction to the session ending.
      expect(screen.getByTestId('where')).toHaveTextContent('/profile');
    });

    it('does not sign out when the question is cancelled', async () => {
      const user = userEvent.setup();
      await renderProfile({ ...BASE, studentType: 'college' });

      await user.click(screen.getByRole('button', { name: /logout/i }));
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));

      expect(env.logout).not.toHaveBeenCalled();
    });
  });

  it('gives unlocked achievements class names that exist in the source', async () => {
    env.getAchievements.mockResolvedValue({
      unlocked: [
        { key: 'first-quiz', name: 'First Quiz', description: 'Finish a quiz', icon: 'trophy', type: 'quiz' },
        { key: 'streak-3', name: 'Three in a Row', description: 'Study three days running', icon: 'flame', type: 'streak' },
      ],
      available: [],
      totalUnlocked: 2,
      totalAvailable: 2,
    });
    await renderProfile({ ...BASE, studentType: 'college' });

    const first = (await screen.findByText('First Quiz')).closest('div.rounded-xl') as HTMLElement;
    const second = screen.getByText('Three in a Row').closest('div.rounded-xl') as HTMLElement;
    expect(first).toHaveClass('bg-pg-coral', 'shadow-clay-coral');
    expect(second).toHaveClass('bg-pg-yellow', 'shadow-clay-yellow');
    expect(`${first.className} ${second.className}`).not.toMatch(/undefined|\$\{/);
  });

  it('calls the chat background setting by the Tutor name', async () => {
    await renderProfile({ ...BASE, studentType: 'college' });

    expect(screen.getByRole('button', { name: /tutor background/i })).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/AI Chat|Chat Background/);
  });

  it('renders nothing, and does not throw, without a signed-in user', async () => {
    env.user = null;

    expect(() =>
      render(
        <MemoryRouter>
          <ProfilePage />
        </MemoryRouter>,
      ),
    ).not.toThrow();
    await act(async () => {});
    expect(screen.queryByText('Profile Information')).not.toBeInTheDocument();
  });
});
