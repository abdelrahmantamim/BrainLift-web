import React, { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { MessageSquare, FolderOpen, BookOpen, BrainCircuit, RefreshCw, type LucideIcon } from 'lucide-react';
import { useAuthStore } from '@/store/authStore';
import { useDashboardStore } from '@/store/dashboardStore';
import { useOnline } from '@/sync';
import DailyGoals from '@/components/dashboard/DailyGoals';
import RecentActivities from '@/components/dashboard/RecentActivities';
import DashboardErrorBoundary from '@/components/dashboard/ErrorBoundary';
import ContinueSection from '@/components/dashboard/ContinueSection';
import ProgressSection from '@/components/dashboard/ProgressSection';
import { ACCENT_CLASSES, type Accent } from '@/components/dashboard/accents';
import { safeFormatDistanceToNow } from '@/utils/dateUtils';
import { cn } from '@/lib/utils';

const QUICK_ACTIONS: Array<{ path: string; label: string; description: string; icon: LucideIcon; accent: Accent }> = [
  { path: '/chat', label: 'Ask the Tutor', description: 'Get an explanation or work through a problem', icon: MessageSquare, accent: 'coral' },
  { path: '/files', label: 'Upload files', description: 'Add notes, slides or readings to study from', icon: FolderOpen, accent: 'teal' },
  { path: '/flashcards', label: 'Study flashcards', description: 'Review a deck or make a new one', icon: BookOpen, accent: 'yellow' },
  { path: '/quizzes', label: 'Take a quiz', description: 'Test what you know', icon: BrainCircuit, accent: 'lilac' },
];

export const HomePage: React.FC = () => {
  const user = useAuthStore((state) => state.user);
  const userId = user?.id ?? null;
  const online = useOnline();
  const {
    dashboardData,
    dailyGoals,
    recentActivities,
    dataSource,
    savedAt,
    isLoading,
    isLoadingActivities,
    isRefreshing,
    activitiesError,
    setAccount,
    loadCached,
    fetchRecentActivities,
    refreshAll,
    startAutoRefresh,
    stopAutoRefresh,
    lastRefresh,
  } = useDashboardStore();

  // Show the last copy this device had straight away; the network fills in after.
  useEffect(() => {
    setAccount(userId);
    void loadCached();
  }, [userId, setAccount, loadCached]);

  // Refresh on arrival and every 30 s, but only with a connection: offline the
  // page stays on its saved data instead of failing over and over.
  useEffect(() => {
    if (!online) return;
    void refreshAll();
    startAutoRefresh();
    return () => stopAutoRefresh();
  }, [online, userId, refreshAll, startAutoRefresh, stopAutoRefresh]);

  const name = dashboardData?.user?.name || user?.name || user?.username || 'Student';
  // Not while the first request of a visit is still out: the saved copy is
  // about to be replaced, and a note that flashes by reads as an error.
  const showingSaved = dataSource === 'saved' && !!dashboardData && (!online || !isLoading);

  return (
    <DashboardErrorBoundary>
      <div className="max-w-7xl mx-auto space-y-8" data-testid="dashboard-page">
        {/* Greeting */}
        <header
          data-testid="dashboard-greeting"
          className="rounded-2xl border-2 border-[color:var(--pg-border)] bg-pg-surface shadow-clay-coral p-4 sm:p-6"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <h1 className="text-2xl sm:text-3xl font-heading font-bold text-pg-navy break-words">
                Welcome back, {name}!
              </h1>
              <p className="mt-1 text-pg-text-secondary font-body">Ready to continue your learning journey?</p>
            </div>
            <div className="flex items-center gap-3">
              {showingSaved ? (
                <span
                  role="status"
                  data-testid="dashboard-saved-note"
                  className="text-xs font-body text-pg-text-secondary"
                >
                  Showing saved data
                  {savedAt ? ` from ${safeFormatDistanceToNow(new Date(savedAt), { addSuffix: true })}` : ''}
                </span>
              ) : (
                lastRefresh && (
                  <span className="text-xs text-pg-text-secondary font-body">
                    Updated {safeFormatDistanceToNow(lastRefresh, { addSuffix: true })}
                  </span>
                )
              )}
              <button
                type="button"
                onClick={() => void refreshAll()}
                disabled={isRefreshing || !online}
                data-testid="dashboard-refresh"
                aria-label="Refresh dashboard"
                title={online ? 'Refresh dashboard' : 'Refreshing needs a connection'}
                className="p-2 text-pg-navy hover:bg-pg-cream rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <RefreshCw aria-hidden="true" className={cn('w-5 h-5', isRefreshing && 'animate-spin')} />
              </button>
            </div>
          </div>
        </header>

        <ContinueSection />

        <ProgressSection
          data={dashboardData}
          isLoading={isLoading}
          online={online}
          onRetry={() => void refreshAll()}
        />

        {/* Quick actions */}
        <section aria-labelledby="quick-actions-heading" data-testid="quick-actions" className="space-y-3">
          <h2 id="quick-actions-heading" className="text-xl font-heading font-bold text-pg-navy">
            Quick actions
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
            {QUICK_ACTIONS.map((action) => {
              const Icon = action.icon;
              const accent = ACCENT_CLASSES[action.accent];
              return (
                <Link
                  key={action.path}
                  to={action.path}
                  className={cn(
                    'flex min-w-0 items-start gap-3 rounded-2xl border-2 border-[color:var(--pg-border)] bg-pg-surface p-4 transition-all duration-200 hover:-translate-y-0.5',
                    accent.shadow,
                    accent.shadowHover,
                  )}
                >
                  <span
                    className={cn(
                      'flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border-2 border-pg-navy',
                      accent.bg,
                    )}
                  >
                    <Icon aria-hidden="true" className="h-5 w-5 text-white" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block font-heading font-semibold text-lg leading-6 text-pg-navy">{action.label}</span>
                    <span className="block text-sm text-pg-text-secondary font-body">{action.description}</span>
                  </span>
                </Link>
              );
            })}
          </div>
        </section>

        {dailyGoals && <DailyGoals goals={dailyGoals} />}

        <RecentActivities
          activities={recentActivities}
          isLoading={isLoadingActivities}
          error={activitiesError}
          onRetry={online ? () => void fetchRecentActivities({ limit: 10 }) : undefined}
        />
      </div>
    </DashboardErrorBoundary>
  );
};
