import React from 'react';
import { MessageSquare, BookOpen, FolderOpen, CheckCircle, Trophy, Award } from 'lucide-react';
import type { RecentActivity } from '@/services/stats.service';
import { safeFormatDistanceToNow } from '@/utils/dateUtils';
import { ActivityItemSkeleton } from '@/components/common/LoadingSkeletons';

interface RecentActivitiesProps {
  activities: RecentActivity[];
  isLoading?: boolean;
  error?: string | null;
  /** Reloads the list in place. Without it the error state has no button. */
  onRetry?: () => void;
}

const getIconComponent = (iconName: string) => {
  const iconMap: Record<string, React.ComponentType<{ className?: string }>> = {
    chatbubbles: MessageSquare,
    trophy: Trophy,
    cards: BookOpen,
    'cloud-upload': FolderOpen,
    book: BookOpen,
    'checkmark-circle': CheckCircle,
    award: Award,
  };

  return iconMap[iconName] || CheckCircle;
};

const getIconColor = (activityType: string) => {
  const colorMap: Record<string, string> = {
    quiz_completed: 'text-pg-teal',
    flashcard_session: 'text-pg-coral',
    chat_session: 'text-pg-lilac',
    file_uploaded: 'text-pg-yellow',
    file_studied: 'text-pg-yellow',
    achievement_unlocked: 'text-pg-coral',
  };

  return colorMap[activityType] || 'text-pg-text-secondary';
};

const ActivityItem: React.FC<{ activity: RecentActivity }> = ({ activity }) => {
  const IconComponent = getIconComponent(activity.icon);
  const iconColor = getIconColor(activity.type);

  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 p-3 rounded-lg">
      <div className={`${iconColor} shrink-0`}>
        <IconComponent className="w-5 h-5" />
      </div>
      <div className="flex-1 min-w-[8rem]">
        <p className="font-heading font-semibold truncate text-pg-navy">{activity.title}</p>
        <p className="text-sm text-pg-text-secondary truncate font-body">{activity.description}</p>
      </div>
      <div className="flex items-center gap-2 flex-shrink-0">
        {activity.pointsEarned > 0 && (
          <span className="text-xs font-heading font-semibold tabular-nums px-2.5 py-1 rounded-lg border-2 border-pg-navy bg-pg-cream text-pg-text whitespace-nowrap">
            +{activity.pointsEarned} pts
          </span>
        )}
        <span className="text-xs font-body text-pg-text-secondary whitespace-nowrap">
          {safeFormatDistanceToNow(activity.timestamp, { addSuffix: true })}
        </span>
      </div>
    </li>
  );
};

const EmptyState: React.FC = () => (
  <div className="text-center py-8" data-testid="activities-empty">
    <CheckCircle className="w-8 h-8 text-pg-text-secondary mx-auto mb-3" />
    <h3 className="text-lg font-heading font-bold text-pg-navy mb-1">No recent activity</h3>
    <p className="text-sm text-pg-text-secondary font-body">Start learning to see your progress here.</p>
  </div>
);

const ErrorState: React.FC<{ error: string; onRetry?: () => void }> = ({ error, onRetry }) => (
  <div className="flex flex-wrap items-center justify-between gap-3 py-4" data-testid="activities-error">
    <p className="min-w-0 text-sm text-pg-text font-body">{error}</p>
    {onRetry && (
      <button
        type="button"
        onClick={onRetry}
        className="shrink-0 px-3 py-1.5 rounded-lg border-2 border-pg-navy text-sm font-heading font-semibold text-pg-navy hover:bg-pg-cream transition-colors"
      >
        Try again
      </button>
    )}
  </div>
);

export const RecentActivities: React.FC<RecentActivitiesProps> = ({
  activities,
  isLoading = false,
  error = null,
  onRetry
}) => {
  // What is already on screen stays there while a refresh runs or after one
  // fails; the skeleton and the error are for when there is nothing to show.
  const hasActivities = activities.length > 0;

  return (
    <section aria-labelledby="recent-activity-heading" data-testid="recent-activity" className="rounded-2xl border-2 border-[color:var(--pg-border)] bg-pg-surface shadow-clay-teal p-4 sm:p-6">
      <h2 id="recent-activity-heading" className="text-xl font-heading font-bold mb-4 text-pg-navy">Recent activity</h2>

      {hasActivities ? (
        <ul className="space-y-2">
          {activities.map((activity) => (
            <ActivityItem key={activity.id} activity={activity} />
          ))}
        </ul>
      ) : isLoading ? (
        <div className="space-y-3">
          {Array.from({ length: 5 }).map((_, index) => (
            <ActivityItemSkeleton key={index} />
          ))}
        </div>
      ) : error ? (
        <ErrorState error={error} onRetry={onRetry} />
      ) : (
        <EmptyState />
      )}
    </section>
  );
};

export default RecentActivities;
