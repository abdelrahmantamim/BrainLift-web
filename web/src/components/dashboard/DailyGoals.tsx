import React from 'react';
import { Trophy, MessageSquare, BookOpen, BrainCircuit } from 'lucide-react';
import type { DailyGoals as DailyGoalsType } from '@/services/stats.service';
import { DailyGoalSkeleton } from '@/components/common/LoadingSkeletons';
import { cn } from '@/lib/utils';
import { ACCENT_CLASSES, type Accent } from './accents';

interface DailyGoalsProps {
  goals: DailyGoalsType;
  isLoading?: boolean;
}

interface GoalItemProps {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  current: number;
  target: number;
  color: Accent;
}

const GoalItem: React.FC<GoalItemProps> = ({
  icon: Icon,
  label,
  current,
  target,
  color
}) => {
  const accent = ACCENT_CLASSES[color];
  // A goal with no target (0, or missing from an older saved copy) is not "complete", it is unset.
  const hasTarget = target > 0;
  const percentage = hasTarget ? Math.min((current / target) * 100, 100) : 0;
  const isCompleted = hasTarget && current >= target;

  return (
    <div className={cn('rounded-2xl border-2 border-[color:var(--pg-border)] bg-pg-surface p-4 space-y-3', accent.shadow)}>
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className={cn('w-9 h-9 shrink-0 rounded-lg border-2 border-pg-navy flex items-center justify-center', accent.bg)}>
            <Icon className="w-4 h-4 text-white" />
          </div>
          <span className="min-w-0 text-sm font-body font-semibold text-pg-navy">{label}</span>
        </div>
        <span className={cn('shrink-0 text-sm font-heading font-bold tabular-nums', isCompleted ? 'text-pg-teal' : 'text-pg-text-secondary')}>
          {isCompleted ? 'Done' : `${current}/${target}`}
        </span>
      </div>
      <div className="w-full bg-pg-cream rounded-full h-3 border-2 border-pg-navy overflow-hidden">
        <div
          className={cn('h-full rounded-full transition-all duration-500 ease-out', isCompleted ? 'bg-pg-teal' : accent.bg)}
          style={{ width: `${percentage}%` }}
        />
      </div>
    </div>
  );
};

export const DailyGoals: React.FC<DailyGoalsProps> = ({ goals, isLoading = false }) => {
  if (isLoading) {
    return (
      <div className="rounded-2xl border-2 border-[color:var(--pg-border)] bg-pg-surface shadow-clay-coral p-4 sm:p-6">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-xl font-heading font-bold text-pg-navy">Daily Quests</h2>
          <div className="animate-pulse bg-pg-cream rounded w-16 h-6 border-2 border-pg-navy" />
        </div>
        <div className="space-y-4">
          {Array.from({ length: 3 }).map((_, index) => (
            <DailyGoalSkeleton key={index} />
          ))}
        </div>
      </div>
    );
  }

  const amount = (value: unknown) => {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : 0;
  };

  const questItems: GoalItemProps[] = [
    {
      icon: MessageSquare,
      label: 'Ask the Tutor',
      current: amount(goals.progress?.chatSessions),
      target: amount(goals.goals?.chatSessions),
      color: 'coral',
    },
    {
      icon: BrainCircuit,
      label: 'Complete a quiz',
      current: amount(goals.progress?.quizzes),
      target: amount(goals.goals?.quizzes),
      color: 'yellow',
    },
    {
      icon: BookOpen,
      label: 'Review flashcards',
      current: amount(goals.progress?.flashcards),
      target: amount(goals.goals?.flashcards),
      color: 'teal',
    },
  ];
  const completion = Math.round(amount(goals.completionPercentage));

  return (
    <section aria-label="Daily quests" data-testid="daily-goals" className="rounded-2xl border-2 border-[color:var(--pg-border)] bg-pg-surface shadow-clay-coral p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
        <div className="flex min-w-0 items-center gap-3">
          <div className="w-9 h-9 shrink-0 rounded-lg bg-pg-coral border-2 border-pg-navy flex items-center justify-center">
            <Trophy className="w-5 h-5 text-white" />
          </div>
          <h2 className="text-xl font-heading font-bold text-pg-navy">Daily Quests</h2>
        </div>
        <div className={`shrink-0 px-3 py-1.5 rounded-pill text-sm font-heading font-bold tabular-nums border-2 border-pg-navy ${
          goals.isCompleted
            ? 'bg-pg-teal text-white shadow-clay-navy'
            : 'bg-pg-yellow text-[#2C3E50] shadow-clay-navy'
        }`}>
          {completion}% complete
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {questItems.map((item, index) => (
          <GoalItem key={index} {...item} />
        ))}
      </div>

      {goals.isCompleted && (
        <div className="mt-6 rounded-2xl border-2 border-[color:var(--pg-border)] shadow-clay-teal p-4 bg-pg-teal">
          <div className="flex items-center gap-3 text-white">
            <Trophy className="w-5 h-5 shrink-0" />
            <span className="font-heading font-bold">Congratulations! You've completed all your daily quests!</span>
          </div>
        </div>
      )}
    </section>
  );
};

export default DailyGoals;
