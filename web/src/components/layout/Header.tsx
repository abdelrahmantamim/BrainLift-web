import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { User, Menu, MessageSquare, Sun, Moon, Monitor } from 'lucide-react';
import { NotificationBell } from '../notifications/NotificationBell';
import { FeedbackForm } from '../FeedbackForm';
import { SaveStatus } from '@/components/sync/SaveStatus';
import { useAuthStore } from '@/store/authStore';
import { useUIStore } from '@/store/uiStore';
import { cn } from '@/lib/utils';

interface HeaderProps {
  onMenuClick?: () => void;
  showMenuButton?: boolean;
  /**
   * How much room the desktop sidebar takes, so the header starts where the
   * sidebar ends. `none` (the default) is the phone layout: full width.
   */
  sidebarWidth?: 'none' | 'collapsed' | 'expanded';
}

const LEFT_OFFSET: Record<NonNullable<HeaderProps['sidebarWidth']>, string> = {
  none: 'left-0',
  collapsed: 'left-0 lg:left-20',
  expanded: 'left-0 lg:left-64',
};

const ICON_BUTTON = 'shrink-0 rounded-lg p-2 text-pg-navy transition-colors hover:bg-pg-cream';

export const Header: React.FC<HeaderProps> = ({ onMenuClick, showMenuButton = false, sidebarWidth = 'none' }) => {
  const [showFeedback, setShowFeedback] = useState(false);
  const user = useAuthStore((state) => state.user);
  const { theme, resolvedTheme, toggleTheme } = useUIStore();

  const themeIcon =
    theme === 'system' ? (
      <Monitor aria-hidden="true" className="icon-md" />
    ) : resolvedTheme === 'dark' ? (
      <Moon aria-hidden="true" className="icon-md" />
    ) : (
      <Sun aria-hidden="true" className="icon-md" />
    );

  const themeTitle =
    theme === 'light'
      ? 'Theme: Light (click for Dark)'
      : theme === 'dark'
      ? 'Theme: Dark (click for System)'
      : 'Theme: System (click for Light)';

  const displayName = user?.name || user?.username || 'Profile';

  return (
    <>
    <header
      className={cn(
        'fixed top-0 right-0 h-16 bg-pg-surface border-b-3 border-pg-navy z-40 transition-all duration-300',
        LEFT_OFFSET[sidebarWidth],
      )}
    >
      <div className="flex h-full items-center justify-between gap-2 px-2 sm:px-4 lg:px-6">
        <div className="flex min-w-0 items-center gap-2 sm:gap-4">
          {showMenuButton && (
            <button
              type="button"
              onClick={onMenuClick}
              aria-label="Open menu"
              className={cn(ICON_BUTTON, 'lg:hidden')}
            >
              <Menu aria-hidden="true" className="icon-md" />
            </button>
          )}
          <SaveStatus />
        </div>

        <div className="flex shrink-0 items-center gap-0.5 sm:gap-2 lg:gap-4">
          {/* Theme Toggle (light -> dark -> system) */}
          <button
            type="button"
            onClick={toggleTheme}
            className={ICON_BUTTON}
            title={themeTitle}
            aria-label={themeTitle}
          >
            {themeIcon}
          </button>

          {/* Feedback Button */}
          <button
            type="button"
            onClick={() => setShowFeedback(true)}
            className={ICON_BUTTON}
            title="Send Feedback"
            aria-label="Send feedback"
          >
            <MessageSquare aria-hidden="true" className="icon-md" />
          </button>

          {/* Notifications */}
          <NotificationBell />

          {/* Profile */}
          <Link
            to="/profile"
            aria-label={displayName === 'Profile' ? 'Profile' : `Profile: ${displayName}`}
            className="flex min-w-0 items-center gap-3 rounded-lg px-1.5 py-1.5 transition-colors hover:bg-pg-cream sm:px-3"
          >
            <div className="avatar-sm flex items-center justify-center overflow-hidden rounded-full border-2 border-pg-navy bg-pg-coral">
              {(user?.avatar_url || user?.avatarUrl) ? (
                <img
                  src={user.avatar_url || user.avatarUrl}
                  alt=""
                  className="h-full w-full object-cover"
                />
              ) : (
                <User aria-hidden="true" className="icon-sm text-white" />
              )}
            </div>
            <span className="hidden max-w-[12rem] truncate text-sm font-body font-semibold text-pg-navy sm:block">
              {displayName}
            </span>
          </Link>
        </div>
      </div>
    </header>

    {/* Feedback Form Modal */}
    <FeedbackForm
      isOpen={showFeedback}
      onClose={() => setShowFeedback(false)}
    />
    </>
  );
};
