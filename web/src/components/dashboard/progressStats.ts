import { BrainCircuit, Clock, Flame, GraduationCap, type LucideIcon } from 'lucide-react';
import type { DashboardData } from '@/services/stats.service';
import type { Accent } from './accents';

export interface Stat {
  id: 'streak' | 'sessions' | 'quizzes' | 'time';
  label: string;
  value: string;
  /** Unit or context for the value. Always present so every card has three rows. */
  detail: string;
  icon: LucideIcon;
  accent: Accent;
}

/** A missing or non-numeric field shows as 0; a card must never read "NaN". */
function count(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

/** "45m", "5h 20m", "1,240h": short enough for a narrow card at any size. */
export function formatStudyTime(totalMinutes: unknown): string {
  const minutes = count(totalMinutes);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours >= 100 || rest === 0) return `${hours.toLocaleString('en-US')}h`;
  return `${hours}h ${rest}m`;
}

export function buildStats(data: DashboardData): Stat[] {
  const current = data.currentStats ?? ({} as Partial<DashboardData['currentStats']>);
  const weekly = data.weeklyStats ?? ({} as Partial<DashboardData['weeklyStats']>);
  const streak = count(current.currentStreak);

  return [
    {
      id: 'streak',
      label: 'Study streak',
      value: streak.toLocaleString('en-US'),
      detail: streak === 1 ? 'day' : 'days',
      icon: Flame,
      accent: 'coral',
    },
    {
      id: 'sessions',
      label: 'Study sessions',
      value: count(current.totalSessions).toLocaleString('en-US'),
      detail: `${count(weekly.sessionsThisWeek).toLocaleString('en-US')} this week`,
      icon: GraduationCap,
      accent: 'teal',
    },
    {
      id: 'quizzes',
      label: 'Quizzes completed',
      value: count(current.totalQuizzes).toLocaleString('en-US'),
      detail: `${count(weekly.quizzesThisWeek).toLocaleString('en-US')} this week`,
      icon: BrainCircuit,
      accent: 'yellow',
    },
    {
      id: 'time',
      label: 'Study time',
      value: formatStudyTime(current.totalStudyMinutes),
      detail: `${formatStudyTime(weekly.studyMinutesThisWeek)} this week`,
      icon: Clock,
      accent: 'lilac',
    },
  ];
}
