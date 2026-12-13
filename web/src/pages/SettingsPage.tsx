import React, { useState } from 'react';
import { Sun, Moon, Monitor, ShieldAlert, ShieldCheck, RotateCcw, Palette, MonitorSmartphone } from 'lucide-react';
import toast from 'react-hot-toast';
import api from '@/services/api';
import { useUIStore, type ThemeMode } from '@/store/uiStore';
import { useDashboardStore } from '@/store/dashboardStore';
import { useOnline } from '@/sync';
import { OfflineNotice } from '@/components/sync/OfflineNotice';
import { BlocklistSection } from '@/components/settings/BlocklistSection';
import { OfflineStudySection } from '@/components/settings/OfflineStudySection';
import { SettingsSection } from '@/components/settings/SettingsSection';
import { QUIET, messageOf } from '@/components/settings/request';
import { Modal } from '@/components/common/Modal';
import { cn } from '@/lib/utils';

const THEME_OPTIONS: { value: ThemeMode; label: string; icon: React.ReactNode }[] = [
  { value: 'light', label: 'Light', icon: <Sun className="w-5 h-5" /> },
  { value: 'dark', label: 'Dark', icon: <Moon className="w-5 h-5" /> },
  { value: 'system', label: 'System', icon: <Monitor className="w-5 h-5" /> },
];

const ThemePicker: React.FC = () => {
  const { theme, setTheme } = useUIStore();
  return (
    <div role="radiogroup" aria-label="Theme" className="grid grid-cols-3 gap-2 sm:gap-3">
      {THEME_OPTIONS.map((option) => {
        const isActive = theme === option.value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={isActive}
            data-testid={`theme-${option.value}`}
            onClick={() => setTheme(option.value)}
            className={cn(
              'flex min-w-0 flex-col items-center gap-2 rounded-xl border-2 p-3 sm:p-4 font-body font-semibold transition-colors',
              isActive
                ? 'border-pg-coral bg-pg-cream text-pg-coral'
                : 'border-[color:var(--pg-border)] text-pg-navy hover:bg-pg-cream',
            )}
          >
            {option.icon}
            {option.label}
          </button>
        );
      })}
    </div>
  );
};

const ResetStatistics: React.FC = () => {
  const online = useOnline();
  const refreshAll = useDashboardStore((state) => state.refreshAll);
  const [showModal, setShowModal] = useState(false);
  const [isResetting, setIsResetting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    if (isResetting) return;
    setShowModal(false);
    setError(null);
  };

  const handleReset = async () => {
    setIsResetting(true);
    setError(null);
    try {
      await api.post('/user/reset-stats', undefined, QUIET);
      toast.success('Your statistics have been reset');
      setShowModal(false);
      // The dashboard keeps its own copy; bring it in line without making the
      // reset look failed if that refresh cannot happen right now.
      void refreshAll().catch(() => undefined);
    } catch (resetError) {
      setError(messageOf(resetError, 'Your statistics could not be reset. Please try again.'));
    } finally {
      setIsResetting(false);
    }
  };

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="font-heading font-semibold text-pg-navy">Reset statistics</p>
          <p className="text-sm text-pg-text-secondary font-body">
            Clears your quiz history and learning statistics. This cannot be undone.
          </p>
        </div>
        <button
          type="button"
          data-testid="reset-stats-button"
          onClick={() => setShowModal(true)}
          disabled={!online}
          className="shrink-0 rounded-lg border-2 border-pg-coral bg-pg-surface px-4 py-2 text-sm font-heading font-semibold text-pg-coral transition-colors hover:bg-pg-cream disabled:cursor-not-allowed disabled:opacity-50"
        >
          Reset statistics
        </button>
      </div>
      {!online && <OfflineNotice feature="Resetting statistics" className="mt-3" />}

      <Modal isOpen={showModal} onClose={close} title="Reset statistics?">
        <div className="flex items-start gap-3 mb-6">
          <ShieldAlert className="w-6 h-6 text-pg-coral flex-shrink-0 mt-0.5" />
          <p className="text-pg-text-secondary font-body">
            This will permanently delete your quiz history and learning statistics. This action cannot be undone.
          </p>
        </div>
        {error && (
          <p role="alert" data-testid="reset-stats-error" className="mb-4 font-body text-sm text-red-600 dark:text-red-400">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-3">
          <button
            type="button"
            onClick={close}
            disabled={isResetting}
            className="px-4 py-2 rounded-lg hover:bg-pg-cream transition-colors font-body font-semibold text-pg-navy disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="reset-stats-confirm"
            onClick={() => void handleReset()}
            disabled={isResetting || !online}
            className="px-4 py-2 bg-pg-coral text-white font-heading font-semibold rounded-lg border-2 border-pg-navy shadow-clay-navy hover:shadow-clay-navy-hover hover:-translate-y-1 transition-all duration-200 disabled:opacity-50 disabled:hover:translate-y-0"
          >
            {isResetting ? 'Resetting...' : 'Reset statistics'}
          </button>
        </div>
      </Modal>
    </>
  );
};

/**
 * Each section is independent: it loads its own data, shows its own loading
 * and error state with a retry in place, and none of its requests raises the
 * global error toast. Opening Settings can therefore never fail as a whole —
 * in a new tab, offline, or while the server is having a bad moment.
 */
export const SettingsPage: React.FC = () => {
  return (
    <div className="max-w-3xl mx-auto p-0 sm:p-4 lg:p-8 space-y-6" data-testid="settings-page">
      <div>
        <h1 className="text-2xl sm:text-3xl font-heading font-bold text-pg-navy">Settings</h1>
        <p className="text-pg-text-secondary font-body mt-1">
          Appearance, offline study, privacy and your data.
        </p>
      </div>

      <SettingsSection id="settings-appearance" title="Appearance" icon={Palette} accent="yellow" testId="settings-appearance-section">
        <ThemePicker />
      </SettingsSection>

      <SettingsSection
        id="settings-offline"
        title="App & offline study"
        icon={MonitorSmartphone}
        accent="teal"
        testId="settings-offline-section"
      >
        <OfflineStudySection />
      </SettingsSection>

      <SettingsSection
        id="settings-blocklist"
        title="Blocked users"
        description="Block an account by its email address, or unblock one you blocked earlier."
        icon={ShieldCheck}
        accent="lilac"
        testId="settings-privacy-section"
      >
        <BlocklistSection />
      </SettingsSection>

      <SettingsSection id="settings-data" title="Data" icon={RotateCcw} accent="coral" testId="settings-data-section">
        <ResetStatistics />
      </SettingsSection>
    </div>
  );
};
