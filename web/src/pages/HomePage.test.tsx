import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import toast from 'react-hot-toast';
import type { DashboardData, DailyGoals, RecentActivity } from '@/services/stats.service';

const env = vi.hoisted(() => ({
  online: true,
  user: { id: 'user-1', name: 'Jordan', email: 'jordan@example.com' } as { id: string; name: string; email: string } | null,
  resumeItems: [] as unknown[],
  drafts: new Map<string, unknown>(),
  stats: {
    getDashboardData: vi.fn(),
    getRecentActivities: vi.fn(),
    getDailyGoals: vi.fn(),
    updateDailyGoals: vi.fn(),
  },
}));

vi.mock('@/sync', () => ({
  useOnline: () => env.online,
  useResumeItems: () => env.resumeItems,
  sync: {
    drafts: {
      get: async (key: string) => env.drafts.get(key),
      set: async (key: string, value: unknown) => void env.drafts.set(key, value),
      remove: async (key: string) => void env.drafts.delete(key),
    },
  },
}));

vi.mock('@/services/stats.service', () => ({ statsService: env.stats }));

vi.mock('@/store/authStore', () => ({
  useAuthStore: (selector: (state: { user: typeof env.user }) => unknown) => selector({ user: env.user }),
}));

vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import { HomePage } from './HomePage';
import { DASHBOARD_CACHE_KEY, useDashboardStore } from '@/store/dashboardStore';

const GOALS: DailyGoals = {
  goalDate: '2026-03-05',
  goals: { quizzes: 2, flashcards: 20, chatSessions: 1, files: 1, studyMinutes: 30 },
  progress: { quizzes: 1, flashcards: 20, chatSessions: 0, files: 0, studyMinutes: 12 },
  isCompleted: false,
  completionPercentage: 40,
};

const ACTIVITY: RecentActivity = {
  id: 'activity-1',
  type: 'quiz_completed',
  title: 'Finished Cell Biology quiz',
  description: 'Scored 8 of 10',
  icon: 'quiz',
  pointsEarned: 50,
  timestamp: new Date().toISOString(),
};

function dashboard(overrides: Partial<DashboardData['currentStats']> = {}): DashboardData {
  return {
    user: { id: 'user-1', name: 'Jordan', email: 'jordan@example.com' },
    currentStats: {
      totalQuizzes: 12,
      totalFlashcards: 340,
      totalSessions: 48,
      totalStudyMinutes: 320,
      currentStreak: 5,
      bestStreak: 9,
      totalPoints: 1200,
      averageQuizScore: 82,
      questionsAnswered: 120,
      correctAnswers: 98,
      ...overrides,
    },
    weeklyStats: { quizzesThisWeek: 3, flashcardsThisWeek: 60, sessionsThisWeek: 7, studyMinutesThisWeek: 95, averageScoreThisWeek: 80 },
    dailyGoal: GOALS,
    recentActivities: [],
    achievements: [],
  };
}

function serverAnswers(data: DashboardData = dashboard()) {
  env.stats.getDashboardData.mockResolvedValue(data);
  env.stats.getRecentActivities.mockResolvedValue({ activities: [ACTIVITY], total: 1 });
  env.stats.getDailyGoals.mockResolvedValue(GOALS);
}

function serverFails(error: unknown = { isAxiosError: true, message: 'Network Error' }) {
  env.stats.getDashboardData.mockRejectedValue(error);
  env.stats.getRecentActivities.mockRejectedValue(error);
  env.stats.getDailyGoals.mockRejectedValue(error);
}

function saveCache(userId: string, data: DashboardData, savedAt = Date.now() - 2 * 60 * 60 * 1000) {
  env.drafts.set(DASHBOARD_CACHE_KEY, { userId, savedAt, dashboardData: data, dailyGoals: GOALS, recentActivities: [ACTIVITY] });
}

const renderPage = () =>
  render(
    <MemoryRouter>
      <HomePage />
    </MemoryRouter>,
  );

const stat = (id: string) => {
  const card = screen.getAllByTestId('stat-card').find((element) => element.getAttribute('data-stat') === id);
  if (!card) throw new Error(`no stat card "${id}"`);
  return within(card);
};

/** True when `first` comes before `second` in the document. */
const precedes = (first: HTMLElement, second: HTMLElement) =>
  Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

describe('HomePage (dashboard)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    env.online = true;
    env.user = { id: 'user-1', name: 'Jordan', email: 'jordan@example.com' };
    env.resumeItems = [];
    env.drafts = new Map();
    for (const method of Object.values(env.stats)) method.mockReset();
    const store = useDashboardStore.getState();
    store.stopAutoRefresh();
    store.setAccount(null);
    useDashboardStore.setState({ isRefreshing: false });
  });

  afterEach(() => {
    // Unmount first: the store is shared, and stopping it under a mounted page is an update outside act().
    cleanup();
    useDashboardStore.getState().stopAutoRefresh();
    vi.useRealTimers();
  });

  describe('layout', () => {
    it('orders the page: greeting, continue, progress, quick actions, daily goals, recent activity', async () => {
      serverAnswers();
      renderPage();
      await screen.findByTestId('daily-goals');

      const order = [
        screen.getByTestId('dashboard-greeting'),
        screen.getByTestId('continue-section'),
        screen.getByTestId('progress-section'),
        screen.getByTestId('quick-actions'),
        screen.getByTestId('daily-goals'),
        screen.getByTestId('recent-activity'),
      ];
      for (let index = 0; index < order.length - 1; index += 1) {
        expect(precedes(order[index], order[index + 1]), `section ${index} before section ${index + 1}`).toBe(true);
      }
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Welcome back, Jordan!');
    });

    it('gives the stat cards their own "Your progress" section, apart from "Continue where you left off"', async () => {
      serverAnswers();
      renderPage();
      await screen.findAllByTestId('stat-card');

      const progress = screen.getByRole('region', { name: 'Your progress' });
      expect(progress).toBe(screen.getByTestId('progress-section'));
      expect(within(progress).getByRole('heading', { level: 2, name: 'Your progress' })).toBeInTheDocument();
      expect(within(progress).getAllByTestId('stat-card')).toHaveLength(4);

      const resume = screen.getByRole('region', { name: 'Continue where you left off' });
      expect(resume).toBe(screen.getByTestId('continue-section'));
      expect(within(resume).queryByTestId('stat-card')).not.toBeInTheDocument();
      expect(resume.contains(progress)).toBe(false);
    });

    it('names the Tutor in quick actions, not "AI Chat"', async () => {
      serverAnswers();
      renderPage();
      await screen.findAllByTestId('stat-card');

      const actions = within(screen.getByTestId('quick-actions'));
      expect(actions.getByRole('link', { name: /ask the tutor/i })).toHaveAttribute('href', '/chat');
      expect(actions.getByRole('link', { name: /upload files/i })).toHaveAttribute('href', '/files');
      expect(actions.getByRole('link', { name: /study flashcards/i })).toHaveAttribute('href', '/flashcards');
      expect(actions.getByRole('link', { name: /take a quiz/i })).toHaveAttribute('href', '/quizzes');
      expect(screen.getByTestId('dashboard-page').textContent).not.toMatch(/AI Chat/i);
    });

    it('shows no conflict prompt', async () => {
      serverAnswers();
      renderPage();
      await screen.findAllByTestId('stat-card');

      expect(screen.queryByTestId('conflict-banner')).not.toBeInTheDocument();
      expect(screen.queryByText(/conflict/i)).not.toBeInTheDocument();
    });
  });

  describe('stat cards', () => {
    it('show label, value and sub-label for each of the four', async () => {
      serverAnswers();
      renderPage();
      await screen.findAllByTestId('stat-card');

      expect(screen.getAllByTestId('stat-card').map((card) => card.getAttribute('data-stat'))).toEqual([
        'streak',
        'sessions',
        'quizzes',
        'time',
      ]);

      expect(stat('streak').getByText('Study streak')).toBeInTheDocument();
      expect(stat('streak').getByTestId('stat-value')).toHaveTextContent(/^5$/);
      expect(stat('streak').getByTestId('stat-detail')).toHaveTextContent(/^days$/);

      expect(stat('sessions').getByText('Study sessions')).toBeInTheDocument();
      expect(stat('sessions').getByTestId('stat-value')).toHaveTextContent(/^48$/);
      expect(stat('sessions').getByTestId('stat-detail')).toHaveTextContent('7 this week');

      expect(stat('quizzes').getByText('Quizzes completed')).toBeInTheDocument();
      expect(stat('quizzes').getByTestId('stat-value')).toHaveTextContent(/^12$/);
      expect(stat('quizzes').getByTestId('stat-detail')).toHaveTextContent('3 this week');

      expect(stat('time').getByText('Study time')).toBeInTheDocument();
      expect(stat('time').getByTestId('stat-value')).toHaveTextContent('5h 20m');
      expect(stat('time').getByTestId('stat-detail')).toHaveTextContent('1h 35m this week');
    });

    it('share one shape: same classes, tabular figures, values on one line', async () => {
      serverAnswers();
      renderPage();
      const cards = await screen.findAllByTestId('stat-card');

      const shape = (card: HTMLElement) =>
        card.className
          .split(/\s+/)
          .filter((name) => !name.startsWith('shadow-'))
          .sort()
          .join(' ');
      expect(new Set(cards.map(shape)).size).toBe(1);
      for (const card of cards) {
        expect(card).toHaveClass('h-full', 'min-w-0');
        const value = within(card).getByTestId('stat-value');
        expect(value).toHaveClass('tabular-nums', 'whitespace-nowrap', 'truncate', 'text-left');
        expect(within(card).getByTestId('stat-detail')).toHaveClass('tabular-nums', 'whitespace-nowrap', 'text-left');
        // One icon per card, the same modest size everywhere.
        const icons = card.querySelectorAll('svg');
        expect(icons).toHaveLength(1);
        expect(icons[0]).toHaveClass('h-4', 'w-4');
        expect(icons[0].parentElement).toHaveClass('h-8', 'w-8', 'shrink-0');
      }
      // Two columns on phones, four on desktop.
      expect(cards[0].parentElement).toHaveClass('grid-cols-2', 'lg:grid-cols-4');
    });

    it('use only class names that exist in the source, never ones assembled at run time', async () => {
      serverAnswers();
      renderPage();
      await screen.findAllByTestId('stat-card');

      const page = screen.getByTestId('dashboard-page');
      const classNames = Array.from(page.querySelectorAll('[class]')).flatMap((element) =>
        (element.getAttribute('class') ?? '').split(/\s+/),
      );
      expect(classNames.filter((name) => /undefined|null|\$\{/.test(name))).toEqual([]);
      // Each card's accent comes from the static map.
      expect(screen.getAllByTestId('stat-card').map((card) => card.className.match(/shadow-clay-\w+/)?.[0])).toEqual([
        'shadow-clay-coral',
        'shadow-clay-teal',
        'shadow-clay-yellow',
        'shadow-clay-lilac',
      ]);
    });

    it('says "day" for a streak of one and never shows NaN for missing numbers', async () => {
      serverAnswers({
        ...dashboard({ currentStreak: 1 }),
        currentStats: { currentStreak: 1 } as DashboardData['currentStats'],
        weeklyStats: undefined as unknown as DashboardData['weeklyStats'],
      });
      renderPage();
      await screen.findAllByTestId('stat-card');

      expect(stat('streak').getByTestId('stat-detail')).toHaveTextContent(/^day$/);
      expect(stat('sessions').getByTestId('stat-value')).toHaveTextContent(/^0$/);
      expect(stat('time').getByTestId('stat-value')).toHaveTextContent(/^0m$/);
      expect(screen.getByTestId('progress-section').textContent).not.toMatch(/NaN|undefined/);
    });

    it('keep large numbers short', async () => {
      serverAnswers(dashboard({ totalSessions: 12345, totalStudyMinutes: 74_400, currentStreak: 365 }));
      renderPage();
      await screen.findAllByTestId('stat-card');

      expect(stat('sessions').getByTestId('stat-value')).toHaveTextContent('12,345');
      expect(stat('time').getByTestId('stat-value')).toHaveTextContent('1,240h');
      expect(stat('streak').getByTestId('stat-value')).toHaveTextContent('365');
    });

    it('show placeholders of the same shape while the first load is out', async () => {
      env.stats.getDashboardData.mockReturnValue(new Promise(() => undefined));
      env.stats.getRecentActivities.mockReturnValue(new Promise(() => undefined));
      env.stats.getDailyGoals.mockReturnValue(new Promise(() => undefined));
      renderPage();

      const loading = await screen.findByTestId('progress-loading');
      expect(loading).toHaveClass('grid-cols-2', 'lg:grid-cols-4');
      expect(loading.children).toHaveLength(4);
      expect(screen.queryByTestId('progress-unavailable')).not.toBeInTheDocument();
    });
  });

  describe('continue where you left off', () => {
    it('is one quiet line with links to Flashcards and Quizzes when nothing is in progress', async () => {
      serverAnswers();
      renderPage();
      await screen.findAllByTestId('stat-card');

      const empty = screen.getByTestId('continue-empty');
      expect(empty.tagName).toBe('P');
      expect(within(empty).getAllByRole('link')).toHaveLength(2);
      expect(within(empty).getByRole('link', { name: 'Flashcards' })).toHaveAttribute('href', '/flashcards');
      expect(within(empty).getByRole('link', { name: 'Quizzes' })).toHaveAttribute('href', '/quizzes');
      expect(screen.queryByTestId('continue-item')).not.toBeInTheDocument();
    });

    it('lists what is in progress with title and detail, newest first, three at most', async () => {
      serverAnswers();
      env.resumeItems = [
        { kind: 'quiz', id: 'q1', title: 'Cell Biology', detail: 'Question 4 of 10', href: '/quizzes/q1/take', updatedAt: 100 },
        { kind: 'flashcards', id: 'd1', title: 'French verbs', detail: '12 of 40 cards', href: '/flashcards/d1/review', updatedAt: 400 },
        { kind: 'quiz', id: 'q2', title: 'World War II', detail: 'Question 1 of 5', href: '/quizzes/q2/take', updatedAt: 300 },
        { kind: 'flashcards', id: 'd2', title: 'Organic chemistry', detail: '3 of 20 cards', href: '/flashcards/d2/review', updatedAt: 200 },
      ];
      renderPage();
      await screen.findAllByTestId('stat-card');

      const items = screen.getAllByTestId('continue-item');
      expect(items).toHaveLength(3);
      expect(items.map((item) => item.getAttribute('href'))).toEqual(['/flashcards/d1/review', '/quizzes/q2/take', '/flashcards/d2/review']);
      expect(items[0]).toHaveAttribute('data-kind', 'flashcards');
      expect(items[0]).toHaveTextContent('French verbs');
      expect(items[0]).toHaveTextContent('Flashcards · 12 of 40 cards');
      expect(items[1]).toHaveTextContent('World War II');
      expect(items[1]).toHaveTextContent('Quiz · Question 1 of 5');
      expect(screen.queryByTestId('continue-empty')).not.toBeInTheDocument();
    });

    it('works without the network: it reads what this device has', async () => {
      env.online = false;
      env.resumeItems = [
        { kind: 'quiz', id: 'q1', title: 'Cell Biology', detail: 'Question 4 of 10', href: '/quizzes/q1/take', updatedAt: 100 },
      ];
      renderPage();

      expect(await screen.findByTestId('continue-item')).toHaveTextContent('Cell Biology');
    });
  });

  describe('offline and failed loads', () => {
    it('saves each successful payload for the signed-in user under dashboard-cache', async () => {
      serverAnswers();
      renderPage();
      await screen.findAllByTestId('stat-card');

      await waitFor(() => expect(env.drafts.get(DASHBOARD_CACHE_KEY)).toMatchObject({ userId: 'user-1', dailyGoals: GOALS }));
      const cached = env.drafts.get(DASHBOARD_CACHE_KEY) as { dashboardData: DashboardData; savedAt: number; recentActivities: RecentActivity[] };
      expect(cached.dashboardData.currentStats.totalQuizzes).toBe(12);
      expect(cached.recentActivities).toEqual([ACTIVITY]);
      expect(typeof cached.savedAt).toBe('number');
    });

    it('shows the last saved data offline, with a small note, and asks the server for nothing', async () => {
      env.online = false;
      saveCache('user-1', dashboard({ totalQuizzes: 11 }));
      renderPage();

      await waitFor(() => expect(screen.getAllByTestId('stat-card')).toHaveLength(4));
      expect(stat('quizzes').getByTestId('stat-value')).toHaveTextContent(/^11$/);
      const note = screen.getByTestId('dashboard-saved-note');
      expect(note).toHaveTextContent(/^Showing saved data from about 2 hours ago$/);
      expect(note).toHaveAttribute('role', 'status');
      expect(screen.getByTestId('daily-goals')).toBeInTheDocument();
      expect(screen.getByText('Finished Cell Biology quiz')).toBeInTheDocument();

      expect(screen.queryByText(/failed to load dashboard/i)).not.toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(env.stats.getDashboardData).not.toHaveBeenCalled();
      expect(env.stats.getRecentActivities).not.toHaveBeenCalled();
      expect(env.stats.getDailyGoals).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(screen.getByTestId('dashboard-refresh')).toBeDisabled();
    });

    it('keeps the saved data on screen when a refresh fails, without a toast or a full-page error', async () => {
      saveCache('user-1', dashboard({ totalQuizzes: 11 }));
      serverFails();
      renderPage();

      await waitFor(() => expect(env.stats.getDashboardData).toHaveBeenCalled());
      expect(await screen.findByTestId('dashboard-saved-note')).toHaveTextContent(/showing saved data/i);
      expect(stat('quizzes').getByTestId('stat-value')).toHaveTextContent(/^11$/);
      expect(screen.getAllByTestId('stat-card')).toHaveLength(4);
      expect(screen.getByText('Finished Cell Biology quiz')).toBeInTheDocument();
      expect(screen.queryByText(/failed to load dashboard/i)).not.toBeInTheDocument();
      expect(screen.queryByTestId('progress-unavailable')).not.toBeInTheDocument();
      expect(toast.error).not.toHaveBeenCalled();
    });

    it('replaces the saved data with the fresh answer and drops the note', async () => {
      saveCache('user-1', dashboard({ totalQuizzes: 11 }));
      serverAnswers(dashboard({ totalQuizzes: 13 }));
      renderPage();

      await waitFor(() => expect(stat('quizzes').getByTestId('stat-value')).toHaveTextContent(/^13$/));
      expect(screen.queryByTestId('dashboard-saved-note')).not.toBeInTheDocument();
      expect((env.drafts.get(DASHBOARD_CACHE_KEY) as { dashboardData: DashboardData }).dashboardData.currentStats.totalQuizzes).toBe(13);
    });

    it("never shows another student's saved data", async () => {
      env.online = false;
      saveCache('someone-else', dashboard({ totalQuizzes: 99 }));
      renderPage();

      expect(await screen.findByTestId('progress-unavailable')).toHaveTextContent(/back online/i);
      expect(screen.queryByTestId('stat-card')).not.toBeInTheDocument();
      expect(screen.queryByTestId('dashboard-saved-note')).not.toBeInTheDocument();
      expect(screen.queryByText('99')).not.toBeInTheDocument();
      // Offline there is nothing a retry could do.
      expect(screen.queryByTestId('progress-retry')).not.toBeInTheDocument();
    });

    it('with nothing saved and a failing server, keeps the page and offers a retry inside the progress section', async () => {
      const user = userEvent.setup();
      serverFails({ isAxiosError: true, response: { status: 500, data: { error: 'Internal error' } } });
      renderPage();

      const unavailable = await screen.findByTestId('progress-unavailable');
      expect(unavailable).toHaveTextContent(/could not be loaded/i);
      expect(screen.queryByText(/failed to load dashboard/i)).not.toBeInTheDocument();
      // The rest of the page is still there and usable.
      expect(screen.getByTestId('dashboard-greeting')).toHaveTextContent('Welcome back, Jordan!');
      expect(screen.getByTestId('continue-section')).toBeInTheDocument();
      expect(within(screen.getByTestId('quick-actions')).getAllByRole('link')).toHaveLength(4);
      expect(screen.getByTestId('activities-error')).toBeInTheDocument();
      expect(toast.error).not.toHaveBeenCalled();

      serverAnswers();
      await user.click(screen.getByTestId('progress-retry'));

      await waitFor(() => expect(screen.getAllByTestId('stat-card')).toHaveLength(4));
      expect(screen.queryByTestId('progress-unavailable')).not.toBeInTheDocument();
    });

    it('still renders when the saved copy cannot be read', async () => {
      env.drafts.get = () => {
        throw new Error('storage is not available');
      };
      serverAnswers();

      expect(() => renderPage()).not.toThrow();

      await waitFor(() => expect(screen.getAllByTestId('stat-card')).toHaveLength(4));
    });
  });

  describe('auto-refresh', () => {
    const setVisibility = (state: 'visible' | 'hidden') => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
    };
    const setBrowserOnline = (value: boolean) => {
      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => value });
    };

    beforeEach(() => {
      vi.useFakeTimers();
      serverAnswers();
    });

    afterEach(() => {
      setVisibility('visible');
      setBrowserOnline(true);
    });

    const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

    it('refreshes on arrival and every 30 seconds', async () => {
      renderPage();
      await settle();
      expect(env.stats.getDashboardData).toHaveBeenCalledTimes(1);

      await advance(29_000);
      expect(env.stats.getDashboardData).toHaveBeenCalledTimes(1);
      await advance(1_000);
      expect(env.stats.getDashboardData).toHaveBeenCalledTimes(2);
      await advance(30_000);
      expect(env.stats.getDashboardData).toHaveBeenCalledTimes(3);
    });

    it('pauses while the tab is hidden and catches up when it is shown again', async () => {
      renderPage();
      await settle();
      expect(env.stats.getDashboardData).toHaveBeenCalledTimes(1);

      setVisibility('hidden');
      await advance(5 * 60_000);
      expect(env.stats.getDashboardData).toHaveBeenCalledTimes(1);
      expect(useDashboardStore.getState().refreshInterval).toBeNull();

      setVisibility('visible');
      await settle();
      expect(env.stats.getDashboardData).toHaveBeenCalledTimes(2);

      await advance(30_000);
      expect(env.stats.getDashboardData).toHaveBeenCalledTimes(3);
    });

    it('does not refresh at once when the tab was hidden only briefly', async () => {
      renderPage();
      await settle();

      setVisibility('hidden');
      await advance(5_000);
      setVisibility('visible');
      await settle();

      expect(env.stats.getDashboardData).toHaveBeenCalledTimes(1);
    });

    it('pauses while offline and resumes when the connection returns', async () => {
      const view = renderPage();
      await settle();
      expect(env.stats.getDashboardData).toHaveBeenCalledTimes(1);

      env.online = false;
      setBrowserOnline(false);
      view.rerender(
        <MemoryRouter>
          <HomePage />
        </MemoryRouter>,
      );
      await advance(5 * 60_000);
      expect(env.stats.getDashboardData).toHaveBeenCalledTimes(1);
      expect(useDashboardStore.getState().refreshInterval).toBeNull();
      // What was loaded stays on screen.
      expect(screen.getAllByTestId('stat-card')).toHaveLength(4);

      env.online = true;
      setBrowserOnline(true);
      view.rerender(
        <MemoryRouter>
          <HomePage />
        </MemoryRouter>,
      );
      await settle();
      expect(env.stats.getDashboardData).toHaveBeenCalledTimes(2);
      await advance(30_000);
      expect(env.stats.getDashboardData).toHaveBeenCalledTimes(3);
    });

    it('skips a tick when the browser reports no connection before the app has noticed', async () => {
      renderPage();
      await settle();

      setBrowserOnline(false);
      await advance(60_000);

      expect(env.stats.getDashboardData).toHaveBeenCalledTimes(1);
    });

    it('stops when the page is left', async () => {
      const view = renderPage();
      await settle();

      view.unmount();
      await advance(5 * 60_000);

      expect(env.stats.getDashboardData).toHaveBeenCalledTimes(1);
      expect(useDashboardStore.getState().refreshInterval).toBeNull();
    });

    it('never toasts when a background refresh fails, and keeps the numbers', async () => {
      renderPage();
      await settle();
      expect(screen.getAllByTestId('stat-card')).toHaveLength(4);

      serverFails();
      await advance(30_000);

      expect(env.stats.getDashboardData).toHaveBeenCalledTimes(2);
      expect(toast.error).not.toHaveBeenCalled();
      expect(screen.getAllByTestId('stat-card')).toHaveLength(4);
      expect(screen.getByTestId('dashboard-saved-note')).toBeInTheDocument();
      expect(screen.queryByText(/failed to load dashboard/i)).not.toBeInTheDocument();
    });
  });

  describe('switching accounts on one browser', () => {
    it("drops the previous student's numbers before showing the next student's page", async () => {
      serverAnswers(dashboard({ totalQuizzes: 12 }));
      const view = renderPage();
      await waitFor(() => expect(stat('quizzes').getByTestId('stat-value')).toHaveTextContent(/^12$/));

      env.user = { id: 'user-2', name: 'Riley', email: 'riley@example.com' };
      env.stats.getDashboardData.mockReturnValue(new Promise(() => undefined));
      view.rerender(
        <MemoryRouter>
          <HomePage />
        </MemoryRouter>,
      );

      await waitFor(() => expect(screen.queryByTestId('stat-card')).not.toBeInTheDocument());
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Welcome back, Riley!');
      expect(screen.queryByTestId('dashboard-saved-note')).not.toBeInTheDocument();
    });
  });
});
