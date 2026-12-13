import React, { useRef, useState } from 'react';
import { CheckCircle2, MonitorSmartphone } from 'lucide-react';
import { useInstallPrompt, type InstallPlatform } from '@/hooks/useInstallPrompt';
import { useSyncStatus, type SyncStatus } from '@/sync';
import { safeFormatDistanceToNow } from '@/utils/dateUtils';

interface Instructions {
  /** Names the browser the steps are for. */
  title: string;
  steps: string[];
}

/** Manual steps for browsers that offer no prompt of their own. */
const INSTRUCTIONS: Record<InstallPlatform, Instructions> = {
  ios: {
    title: 'On iPhone or iPad (Safari)',
    steps: ['Tap the Share button.', 'Choose “Add to Home Screen”.', 'Tap “Add”.'],
  },
  android: {
    title: 'On Android (Chrome)',
    steps: ['Open the browser menu (⋮).', 'Choose “Add to Home screen”. Some versions list it under “Install”.', 'Confirm.'],
  },
  'desktop-chromium': {
    title: 'In Chrome or Edge',
    steps: [
      'Click the install icon at the right end of the address bar.',
      'If it is not there, open the browser menu, then “Save and share” → “Create shortcut”.',
    ],
  },
  'desktop-safari': {
    title: 'In Safari on Mac',
    steps: ['Open the File menu.', 'Choose “Add to Dock”.'],
  },
  firefox: {
    title: 'In Firefox',
    steps: [
      'Firefox on a computer has no option to add a web app.',
      'Bookmark this page instead (Ctrl+D, or ⌘D on a Mac) to get back quickly — offline study still works in the tab.',
    ],
  },
  other: {
    title: 'In this browser',
    steps: [
      'Open the browser menu and look for “Add to Home screen”, “Create shortcut” or “Add to Dock”.',
      'If there is no such option, bookmark this page — offline study still works in the tab.',
    ],
  },
};

const STATE_TEXT: Record<SyncStatus['state'], string> = {
  saved: 'All changes saved',
  saving: 'Saving…',
  offline: 'Saved on this device — it will sync when you are back online',
  paused: 'Saved on this device — sync resumes when you sign in again',
};

function plural(count: number, one: string, many: string): string {
  return `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;
}

function amount(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

/**
 * "App & offline study": the shortcut to open BrainLift like an app, and a
 * read-only account of offline study and sync. Both are automatic, so there
 * is nothing to switch on and no button to press.
 */
export const OfflineStudySection: React.FC = () => {
  const { canPrompt, installed, platform, prompt } = useInstallPrompt();
  const status = useSyncStatus();
  const instructionsRef = useRef<HTMLDivElement>(null);
  const [isPrompting, setIsPrompting] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  // The browser can withdraw its prompt between render and click.
  const [promptFailed, setPromptFailed] = useState(false);

  const showInstructions = !installed && (!canPrompt || promptFailed);
  const instructions = INSTRUCTIONS[platform] ?? INSTRUCTIONS.other;

  const handleAddShortcut = async () => {
    if (showInstructions) {
      // Nothing to launch here: point at the steps instead of doing nothing.
      instructionsRef.current?.focus();
      instructionsRef.current?.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    setIsPrompting(true);
    setDismissed(false);
    try {
      const outcome = await prompt();
      if (outcome === 'dismissed') setDismissed(true);
      if (outcome === 'unavailable') setPromptFailed(true);
    } catch {
      setPromptFailed(true);
    } finally {
      setIsPrompting(false);
    }
  };

  const pendingChanges = amount(status?.pendingChanges);
  const pendingUploads = amount(status?.pendingUploads);
  const needsAttention = amount(status?.needsAttention);
  const stateText = STATE_TEXT[status?.state] ?? STATE_TEXT.saved;
  const lastSynced =
    typeof status?.lastSyncedAt === 'number' && status.lastSyncedAt > 0
      ? safeFormatDistanceToNow(new Date(status.lastSyncedAt), { addSuffix: true })
      : null;

  return (
    <div className="space-y-6">
      {/* Shortcut */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="font-heading font-semibold text-pg-navy">Open BrainLift like an app</p>
            <p className="font-body text-sm text-pg-text-secondary">
              A shortcut on your home screen or desktop opens BrainLift in its own window, online or offline.
            </p>
          </div>
          {installed ? (
            <p
              data-testid="add-shortcut-installed"
              className="inline-flex shrink-0 items-center gap-2 font-body text-sm font-semibold text-pg-text"
            >
              <CheckCircle2 aria-hidden="true" className="h-4 w-4 text-pg-teal" />
              Already added on this device
            </p>
          ) : (
            <button
              type="button"
              data-testid="add-shortcut-button"
              onClick={() => void handleAddShortcut()}
              disabled={isPrompting}
              aria-describedby={showInstructions ? 'add-shortcut-instructions' : undefined}
              className="inline-flex shrink-0 items-center gap-2 rounded-lg border-2 border-pg-navy bg-pg-teal px-4 py-2 font-heading text-sm font-semibold text-white transition-all hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <MonitorSmartphone aria-hidden="true" className="h-4 w-4" />
              Add web-app shortcut
            </button>
          )}
        </div>

        {dismissed && !installed && (
          <p role="status" data-testid="add-shortcut-dismissed" className="font-body text-sm text-pg-text-secondary">
            No shortcut was added. You can add one from here whenever you like.
          </p>
        )}

        {showInstructions && (
          <div
            id="add-shortcut-instructions"
            ref={instructionsRef}
            tabIndex={-1}
            data-testid="add-shortcut-instructions"
            data-platform={platform}
            className="rounded-xl border-2 border-dashed border-[color:var(--pg-border)] bg-pg-cream p-3 outline-none focus-visible:border-pg-coral"
          >
            <p className="font-heading text-sm font-semibold text-pg-navy">{instructions.title}</p>
            <ol className="mt-1 list-decimal space-y-1 pl-5 font-body text-sm text-pg-text">
              {instructions.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          </div>
        )}
      </div>

      {/* Offline study and sync: status only */}
      <div className="space-y-3 border-t-2 border-[color:var(--pg-border)] pt-4" data-testid="offline-status">
        <p className="font-heading font-semibold text-pg-navy">Offline study and sync</p>
        <ul className="list-disc space-y-1 pl-5 font-body text-sm text-pg-text">
          <li>
            <span className="font-semibold">Works offline:</span> studying flashcards, taking quizzes, and creating or
            editing decks and quizzes. Files you add while offline upload when a connection returns.
          </li>
          <li>
            <span className="font-semibold">Needs a connection:</span> the Tutor, generating flashcards or quizzes, and
            deleting files.
          </li>
        </ul>

        <dl className="grid grid-cols-1 gap-x-6 gap-y-2 font-body text-sm sm:grid-cols-2">
          <div className="min-w-0">
            <dt className="text-pg-text-secondary">Save state</dt>
            <dd data-testid="sync-state" data-state={status?.state ?? 'saved'} className="font-semibold text-pg-text">
              {stateText}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-pg-text-secondary">Last synced</dt>
            <dd data-testid="sync-last-synced" className="font-semibold text-pg-text">
              {lastSynced ?? 'Not yet on this device'}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-pg-text-secondary">Changes waiting to sync</dt>
            <dd data-testid="sync-pending-changes" className="font-semibold tabular-nums text-pg-text">
              {pendingChanges === 0 ? 'None' : plural(pendingChanges, 'change', 'changes')}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-pg-text-secondary">Files waiting to upload</dt>
            <dd data-testid="sync-pending-uploads" className="font-semibold tabular-nums text-pg-text">
              {pendingUploads === 0 ? 'None' : plural(pendingUploads, 'file', 'files')}
            </dd>
          </div>
        </dl>

        {needsAttention > 0 && (
          <p data-testid="sync-needs-attention" className="font-body text-sm text-pg-text">
            {plural(needsAttention, 'change', 'changes')} could not be saved to your account and{' '}
            {needsAttention === 1 ? 'is' : 'are'} kept on this device. Review {needsAttention === 1 ? 'it' : 'them'} on
            the Flashcards or Quizzes page.
          </p>
        )}

        <p data-testid="sync-automatic-note" className="font-body text-sm text-pg-text-secondary">
          Sync is automatic: every change is saved on this device first and sent to your account as soon as there is a
          connection.
        </p>
      </div>
    </div>
  );
};
