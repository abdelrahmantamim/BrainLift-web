import React, { useEffect, useState } from 'react';
import { FileText, Loader2, Sparkles, StickyNote } from 'lucide-react';
import toast from 'react-hot-toast';
import { sync, useOnline } from '@/sync';
import { OfflineNotice } from '@/components/sync/OfflineNotice';
import { cn } from '@/lib/utils';
import { describeGenerationFailure, flashcardService } from '@/services/flashcard.service';
import { fileService } from '@/services/file.service';
import { checkAndGate, invalidateCache } from '@/utils/limits';
import { Dialog } from './Dialog';
import { MAX_CARDS, MIN_CARDS, validateGeneration, type GenerationMode, type GenerationProblems } from './generationForm';

interface FlashcardGenerationModalProps {
  isOpen: boolean;
  onClose: () => void;
  preselectedFileId?: string | null;
  defaultMode?: GenerationMode;
}

const MODES: Array<{ mode: GenerationMode; title: string; hint: string; icon: typeof Sparkles; active: string }> = [
  { mode: 'topic', title: 'From a topic', hint: 'AI writes cards about a topic', icon: Sparkles, active: 'bg-pg-coral/20' },
  { mode: 'files', title: 'From files', hint: 'Cards from your documents', icon: FileText, active: 'bg-pg-teal/20' },
  { mode: 'notes', title: 'From notes', hint: 'Turn pasted notes into cards', icon: StickyNote, active: 'bg-pg-lilac/20' },
];

const FIELD = 'input-auth w-full';

/**
 * Generate a deck with AI, from a topic, from uploaded files or from pasted
 * notes. This is one of the few things that need a connection: offline it
 * says so and cannot be submitted. The new deck arrives through sync.
 */
export const FlashcardGenerationModal: React.FC<FlashcardGenerationModalProps> = (props) => {
  // Mounted only while open, so every opening starts from a clean form.
  if (!props.isOpen) return null;
  return <GenerationDialog {...props} />;
};

const GenerationDialog: React.FC<FlashcardGenerationModalProps> = ({ onClose, preselectedFileId, defaultMode }) => {
  const online = useOnline();
  const [mode, setMode] = useState<GenerationMode>(preselectedFileId ? 'files' : (defaultMode ?? 'topic'));
  const [topic, setTopic] = useState('');
  const [notes, setNotes] = useState('');
  const [fileIds, setFileIds] = useState<string[]>(preselectedFileId ? [preselectedFileId] : []);
  const [cardCount, setCardCount] = useState('10');
  const [additionalContext, setAdditionalContext] = useState('');
  const [files, setFiles] = useState<Array<{ id: string; name: string }> | null>(null);
  const [filesFailed, setFilesFailed] = useState(false);
  const [problems, setProblems] = useState<GenerationProblems>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);

  // The file list is only needed (and only fetched) for "From files".
  useEffect(() => {
    if (mode !== 'files' || files !== null || !online) return undefined;
    let cancelled = false;
    setFilesFailed(false);
    fileService
      .getFiles()
      .then((userFiles) => {
        if (!cancelled) setFiles(userFiles.map((file) => ({ id: file.id, name: file.fileName })));
      })
      .catch(() => {
        if (!cancelled) setFilesFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [mode, files, online]);

  const chooseMode = (next: GenerationMode) => {
    setMode(next);
    // What was wrong with one mode says nothing about another.
    setProblems({});
    setFailure(null);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (generating || !online) return;
    const found = validateGeneration({ mode, topic, notes, fileIds, cardCount });
    setProblems(found);
    setFailure(null);
    if (Object.keys(found).length > 0) return;
    if (!(await checkAndGate('flashcard', 'flashcard_generation'))) return;

    setGenerating(true);
    try {
      await flashcardService.generateFlashcards({
        mode,
        topic: mode === 'topic' ? topic.trim() : undefined,
        fileIds: mode === 'files' ? fileIds : undefined,
        notes: mode === 'notes' ? notes.trim() : undefined,
        cardCount: Number(cardCount),
        additionalContext: additionalContext.trim() || undefined,
      });
      invalidateCache();
      // The deck was made on the server; bring it to this device now.
      sync.requestSync();
      toast.success('Flashcard deck generated!');
      onClose();
    } catch (error) {
      // Shown here, next to the form it is about (no second toast).
      setFailure(describeGenerationFailure(error).message);
    } finally {
      setGenerating(false);
    }
  };

  const close = () => {
    if (!generating) onClose();
  };

  return (
    <Dialog title="Generate flashcards" onClose={close} testId="generate-dialog" widthClassName="max-w-2xl">
      <form onSubmit={(event) => void handleSubmit(event)} noValidate data-mode={mode}>
        {!online && <OfflineNotice feature="Generating flashcards" className="mb-4" />}

        <fieldset className="mb-5 min-w-0">
          <legend className="mb-2 font-body text-sm font-medium text-pg-navy">Make cards</legend>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {MODES.map(({ mode: option, title, hint, icon: Icon, active }) => (
              <button
                key={option}
                type="button"
                data-testid={`generate-mode-${option}`}
                aria-pressed={mode === option}
                onClick={() => chooseMode(option)}
                className={cn(
                  'flex min-w-0 items-center gap-3 rounded-xl border-2 border-pg-navy p-3 text-left font-body transition-colors sm:flex-col sm:items-center sm:text-center',
                  mode === option ? active : 'bg-pg-surface hover:bg-pg-cream',
                )}
              >
                <Icon className="h-6 w-6 shrink-0 text-pg-text" aria-hidden="true" />
                <span className="min-w-0">
                  <span className="block font-heading text-pg-navy">{title}</span>
                  <span className="block text-sm text-pg-text-secondary">{hint}</span>
                </span>
              </button>
            ))}
          </div>
        </fieldset>

        {mode === 'topic' && (
          <div className="mb-5">
            <label htmlFor="generate-topic" className="mb-2 block font-body text-sm font-medium text-pg-navy">
              Topic *
            </label>
            <input
              id="generate-topic"
              type="text"
              data-testid="generate-topic"
              value={topic}
              onChange={(event) => setTopic(event.target.value)}
              placeholder="e.g., Spanish vocabulary, human anatomy, JavaScript concepts"
              aria-invalid={!!problems.topic}
              className={cn(FIELD, problems.topic && 'border-red-500')}
            />
            {problems.topic && (
              <p role="alert" data-testid="generate-problem" className="mt-1 font-body text-sm text-pg-coral">
                {problems.topic}
              </p>
            )}
          </div>
        )}

        {mode === 'files' && (
          <div className="mb-5">
            <p id="generate-files-label" className="mb-2 font-body text-sm font-medium text-pg-navy">
              Files *
            </p>
            {!online && files === null ? (
              <p className="py-4 text-center font-body text-sm text-pg-text-secondary">Your files are listed when you are back online.</p>
            ) : filesFailed ? (
              <p className="py-4 text-center font-body text-sm text-pg-text-secondary">
                Your files could not be loaded.{' '}
                <button type="button" onClick={() => setFiles(null)} className="font-semibold text-pg-text underline">
                  Try again
                </button>
              </p>
            ) : files === null ? (
              <div className="flex items-center justify-center py-6" aria-busy="true">
                <Loader2 className="h-6 w-6 animate-spin text-pg-text-secondary" aria-hidden="true" />
              </div>
            ) : files.length === 0 ? (
              <p className="py-4 text-center font-body text-sm text-pg-text-secondary">No files uploaded yet.</p>
            ) : (
              <ul aria-labelledby="generate-files-label" className="max-h-48 space-y-2 overflow-y-auto">
                {files.map((file) => (
                  <li key={file.id}>
                    <label className="flex min-w-0 cursor-pointer items-center gap-3 rounded-xl border-2 border-pg-border bg-pg-surface p-3 transition-colors hover:bg-pg-cream">
                      <input
                        type="checkbox"
                        data-testid="generate-file"
                        checked={fileIds.includes(file.id)}
                        onChange={(event) =>
                          setFileIds((current) =>
                            event.target.checked ? [...current.filter((id) => id !== file.id), file.id] : current.filter((id) => id !== file.id),
                          )
                        }
                        className="h-4 w-4 shrink-0 rounded accent-pg-teal"
                      />
                      <span className="min-w-0 flex-1 break-words font-body text-pg-text [overflow-wrap:anywhere]">{file.name}</span>
                    </label>
                  </li>
                ))}
              </ul>
            )}
            {problems.fileIds && (
              <p role="alert" data-testid="generate-problem" className="mt-1 font-body text-sm text-pg-coral">
                {problems.fileIds}
              </p>
            )}
          </div>
        )}

        {mode === 'notes' && (
          <div className="mb-5">
            <label htmlFor="generate-notes" className="mb-2 block font-body text-sm font-medium text-pg-navy">
              Notes *
            </label>
            <textarea
              id="generate-notes"
              data-testid="generate-notes"
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              placeholder="Paste your notes here…"
              rows={6}
              aria-invalid={!!problems.notes}
              className={cn(FIELD, 'resize-y', problems.notes && 'border-red-500')}
            />
            {problems.notes ? (
              <p role="alert" data-testid="generate-problem" className="mt-1 font-body text-sm text-pg-coral">
                {problems.notes}
              </p>
            ) : (
              <p className="mt-1 font-body text-sm text-pg-text-secondary">The key ideas in your notes become cards.</p>
            )}
          </div>
        )}

        <div className="mb-5">
          <label htmlFor="generate-count" className="mb-2 block font-body text-sm font-medium text-pg-navy">
            Number of cards
          </label>
          <input
            id="generate-count"
            type="number"
            inputMode="numeric"
            data-testid="generate-count"
            value={cardCount}
            min={MIN_CARDS}
            max={MAX_CARDS}
            onChange={(event) => setCardCount(event.target.value)}
            aria-invalid={!!problems.cardCount}
            className={cn(FIELD, problems.cardCount && 'border-red-500')}
          />
          {problems.cardCount ? (
            <p role="alert" data-testid="generate-problem" className="mt-1 font-body text-sm text-pg-coral">
              {problems.cardCount}
            </p>
          ) : (
            <p className="mt-1 font-body text-sm text-pg-text-secondary">
              Between {MIN_CARDS} and {MAX_CARDS} cards
            </p>
          )}
        </div>

        <div className="mb-5">
          <label htmlFor="generate-context" className="mb-2 block font-body text-sm font-medium text-pg-navy">
            Anything to focus on? (optional)
          </label>
          <textarea
            id="generate-context"
            data-testid="generate-context"
            value={additionalContext}
            onChange={(event) => setAdditionalContext(event.target.value)}
            placeholder="Specific areas or instructions…"
            rows={2}
            className={cn(FIELD, 'resize-y')}
          />
        </div>

        {failure && (
          <p role="alert" data-testid="generate-error" className="mb-4 rounded-xl border-2 border-pg-coral bg-pg-coral/10 px-3 py-2 font-body text-sm text-pg-text">
            {failure}
          </p>
        )}

        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <button type="button" onClick={close} disabled={generating} className="pg-btn pg-btn-outline justify-center disabled:opacity-50">
            Cancel
          </button>
          <button
            type="submit"
            data-testid="generate-submit"
            disabled={generating || !online}
            className="pg-btn pg-btn-coral justify-center disabled:cursor-not-allowed disabled:opacity-50"
          >
            {generating ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                Generating…
              </>
            ) : (
              <>
                <Sparkles className="h-4 w-4" aria-hidden="true" />
                Generate deck
              </>
            )}
          </button>
        </div>
      </form>
    </Dialog>
  );
};
