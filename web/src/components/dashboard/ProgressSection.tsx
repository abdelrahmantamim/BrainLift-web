import React from 'react';
import { RefreshCw } from 'lucide-react';
import type { DashboardData } from '@/services/stats.service';
import { cn } from '@/lib/utils';
import { ACCENT_CLASSES } from './accents';
import { buildStats, type Stat } from './progressStats';

interface ProgressSectionProps {
  data: DashboardData | null;
  isLoading: boolean;
  /** False while the device has no connection: a retry cannot work then. */
  online: boolean;
  onRetry: () => void;
}

// One card shape for the loaded and the loading state, so nothing shifts when
// the numbers arrive: label (two lines reserved), value, detail — all
// left-aligned, with the icon tile fixed in the top-right corner.
const CARD_CLASS = 'flex h-full min-w-0 flex-col rounded-2xl border-2 border-[color:var(--pg-border)] bg-pg-surface p-3 sm:p-4';
const GRID_CLASS = 'grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4';

const StatCard: React.FC<{ stat: Stat }> = ({ stat }) => {
  const Icon = stat.icon;
  const accent = ACCENT_CLASSES[stat.accent];
  return (
    <li data-testid="stat-card" data-stat={stat.id} className={cn(CARD_CLASS, accent.shadow)}>
      <div className="flex items-start justify-between gap-2">
        <p className="min-h-[2.5rem] min-w-0 text-left font-body text-xs font-semibold leading-5 text-pg-text-secondary sm:text-sm sm:leading-5">
          {stat.label}
        </p>
        <span
          className={cn(
            'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border-2 border-pg-navy',
            accent.bg,
          )}
        >
          <Icon aria-hidden="true" className="h-4 w-4 text-white" />
        </span>
      </div>
      <p
        data-testid="stat-value"
        className="mt-1 truncate whitespace-nowrap text-left font-heading text-2xl font-bold leading-8 tabular-nums text-pg-navy"
      >
        {stat.value}
      </p>
      <p
        data-testid="stat-detail"
        className="truncate whitespace-nowrap text-left font-body text-xs leading-4 tabular-nums text-pg-text-secondary"
      >
        {stat.detail}
      </p>
    </li>
  );
};

const StatCardPlaceholder: React.FC = () => (
  <li aria-hidden="true" className={cn(CARD_CLASS, 'shadow-clay-teal')}>
    <div className="flex items-start justify-between gap-2">
      <div className="min-h-[2.5rem] flex-1">
        <div className="h-4 w-20 max-w-full animate-pulse rounded bg-pg-cream" />
      </div>
      <div className="h-8 w-8 shrink-0 animate-pulse rounded-lg bg-pg-cream" />
    </div>
    <div className="mt-1 h-8 w-16 animate-pulse rounded bg-pg-cream" />
    <div className="mt-1 h-3 w-20 max-w-full animate-pulse rounded bg-pg-cream" />
  </li>
);

/** "Your progress": the four stat cards, under their own heading. */
export const ProgressSection: React.FC<ProgressSectionProps> = ({ data, isLoading, online, onRetry }) => {
  const stats = data ? buildStats(data) : [];

  return (
    <section aria-labelledby="progress-heading" data-testid="progress-section" className="space-y-3">
      <h2 id="progress-heading" className="text-xl font-heading font-bold text-pg-navy">
        Your progress
      </h2>

      {data ? (
        <ul className={GRID_CLASS}>
          {stats.map((stat) => (
            <StatCard key={stat.id} stat={stat} />
          ))}
        </ul>
      ) : isLoading ? (
        <ul className={GRID_CLASS} data-testid="progress-loading" aria-label="Loading your progress">
          {Array.from({ length: 4 }).map((_, index) => (
            <StatCardPlaceholder key={index} />
          ))}
        </ul>
      ) : (
        <div
          data-testid="progress-unavailable"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border-2 border-dashed border-[color:var(--pg-border)] bg-pg-surface p-4"
        >
          <p className="min-w-0 font-body text-sm text-pg-text">
            {online
              ? 'Your progress could not be loaded right now.'
              : 'Your progress will show here when you are back online. Flashcards and quizzes still work offline.'}
          </p>
          {online && (
            <button
              type="button"
              onClick={onRetry}
              data-testid="progress-retry"
              className="inline-flex shrink-0 items-center gap-2 rounded-lg border-2 border-pg-navy px-3 py-1.5 font-heading text-sm font-semibold text-pg-navy transition-colors hover:bg-pg-cream"
            >
              <RefreshCw aria-hidden="true" className="h-4 w-4" />
              Try again
            </button>
          )}
        </div>
      )}
    </section>
  );
};

export default ProgressSection;
