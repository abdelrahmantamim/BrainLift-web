import React from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { ACCENT_CLASSES, type Accent } from '@/components/dashboard/accents';

interface BoundaryProps {
  children: React.ReactNode;
}

interface BoundaryState {
  failed: boolean;
  /** Bumped by "Try again" so the section's content mounts fresh. */
  attempt: number;
}

/**
 * Keeps a rendering failure inside the section it happened in: the rest of
 * Settings stays usable and the section offers a retry in place.
 */
class SectionBoundary extends React.Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { failed: false, attempt: 0 };

  static getDerivedStateFromError(): Partial<BoundaryState> {
    return { failed: true };
  }

  componentDidCatch(error: Error) {
    console.error('Settings section failed to render:', error);
  }

  retry = () => {
    this.setState((previous) => ({ failed: false, attempt: previous.attempt + 1 }));
  };

  render() {
    if (this.state.failed) {
      return (
        <div role="alert" data-testid="settings-section-error" className="flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-0 font-body text-sm text-pg-text">This section could not be shown.</p>
          <button
            type="button"
            onClick={this.retry}
            className="shrink-0 rounded-lg border-2 border-pg-navy px-3 py-1.5 font-heading text-sm font-semibold text-pg-navy transition-colors hover:bg-pg-cream"
          >
            Try again
          </button>
        </div>
      );
    }
    return <React.Fragment key={this.state.attempt}>{this.props.children}</React.Fragment>;
  }
}

interface SettingsSectionProps {
  /** Used for the heading id (`<id>-heading`), which labels the section. */
  id: string;
  title: string;
  description?: string;
  icon?: LucideIcon;
  accent: Accent;
  testId?: string;
  children: React.ReactNode;
}

/** One card on the Settings page. Each loads, fails and retries on its own. */
export const SettingsSection: React.FC<SettingsSectionProps> = ({
  id,
  title,
  description,
  icon: Icon,
  accent,
  testId,
  children,
}) => (
  <section
    aria-labelledby={`${id}-heading`}
    data-testid={testId}
    className={cn('rounded-2xl border-2 border-[color:var(--pg-border)] bg-pg-surface p-4 sm:p-6', ACCENT_CLASSES[accent].shadow)}
  >
    <div className="mb-4">
      <div className="flex items-center gap-2">
        {Icon && <Icon aria-hidden="true" className="h-5 w-5 shrink-0 text-pg-navy" />}
        <h2 id={`${id}-heading`} className="font-heading text-lg font-bold text-pg-navy">
          {title}
        </h2>
      </div>
      {description && <p className="mt-1 font-body text-sm text-pg-text-secondary">{description}</p>}
    </div>
    <SectionBoundary>{children}</SectionBoundary>
  </section>
);
