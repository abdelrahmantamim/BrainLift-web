import React, { useEffect, useMemo, useState } from 'react';
import { Brain, Download, FileText, Grid, List, NotebookPen, PenLine, Plus, Search, Sparkles } from 'lucide-react';
import toast from 'react-hot-toast';
import { useLocation, useNavigate } from 'react-router-dom';
import { cn } from '@/lib/utils';
import { Modal } from '@/components/common/Modal';
import { Select } from '@/components/ui/Select';
import { ConflictBanner } from '@/components/sync/ConflictBanner';
import { SectionHistoryLink } from '@/components/sync/SectionHistoryLink';
import { OfflineNotice } from '@/components/sync/OfflineNotice';
import { QuizCard } from '@/components/quiz/QuizCard';
import { QuizGenerationModal } from '@/components/quiz/QuizGenerationModal';
import { TagsInput } from '@/components/quiz/TagsInput';
import { normalizeTags, startBlocker } from '@/components/quiz/quizEditor';
import { quizService } from '@/services/quiz.service';
import { sync, useDraft, useOnline, useQuizzes } from '@/sync';
import type { Quiz } from '@/sync';
import { DIFFICULTY_OPTIONS, categoryOptions, getCategoryInfo, isQuizDifficulty } from '@/types/quiz.types';
import type { QuizGenerationMode } from '@/types/quiz.types';

interface QuizFilters {
  search: string;
  viewMode: 'grid' | 'list';
  category: string;
  difficulty: string;
}

const DEFAULT_FILTERS: QuizFilters = { search: '', viewMode: 'grid', category: '', difficulty: '' };
const PAGE_SIZE = 12;

const fieldClass =
  'block w-full min-w-0 rounded-xl border-2 border-[color:var(--pg-border)] bg-pg-surface px-3.5 py-2.5 text-base font-body text-pg-text placeholder:text-pg-text-secondary focus:border-pg-coral focus:outline-none focus:ring-0';
const secondaryButton =
  'inline-flex items-center justify-center gap-2 rounded-xl border-2 border-pg-navy bg-pg-surface px-4 py-2.5 font-body font-semibold text-pg-navy transition-colors hover:bg-pg-cream disabled:cursor-not-allowed disabled:opacity-50';
const primaryButton =
  'btn-gradient inline-flex items-center justify-center gap-2 rounded-xl px-4 py-2.5 font-heading text-white disabled:cursor-not-allowed disabled:opacity-50';

function matchesFilters(quiz: Quiz, filters: QuizFilters): boolean {
  if (filters.category && (quiz.category ?? '') !== filters.category) return false;
  if (filters.difficulty && (quiz.difficulty ?? '') !== filters.difficulty) return false;
  const needle = filters.search.trim().toLowerCase();
  if (!needle) return true;
  return (
    quiz.title.toLowerCase().includes(needle) ||
    (quiz.description ?? '').toLowerCase().includes(needle) ||
    (quiz.category ?? '').toLowerCase().includes(needle) ||
    (quiz.tags ?? []).some((tag) => tag.toLowerCase().includes(needle))
  );
}

function saveFailed(error: unknown): void {
  const message = error instanceof Error && /quota|storage/i.test(`${error.name} ${error.message}`) ? "Couldn't save — storage is full" : "Couldn't save on this device. Please try again.";
  toast.error(message);
}

export const QuizzesPage: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const online = useOnline();
  const { data: quizzes, loading } = useQuizzes();
  const { value: storedFilters, setValue: setFilters, ready: filtersReady } = useDraft<QuizFilters>('filters:quizzes', DEFAULT_FILTERS);
  // A stored value from an older build may miss a field.
  const filters = useMemo(() => ({ ...DEFAULT_FILTERS, ...storedFilters }), [storedFilters]);

  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [showCreateOptions, setShowCreateOptions] = useState(false);
  const [generate, setGenerate] = useState<{ mode: QuizGenerationMode; fileId: string | null } | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [importId, setImportId] = useState('');
  const [importing, setImporting] = useState(false);
  const [renaming, setRenaming] = useState<{ quiz: Quiz; title: string; description: string } | null>(null);
  const [tagging, setTagging] = useState<{ quiz: Quiz; tags: string[]; category: string; difficulty: string } | null>(null);
  const [deleting, setDeleting] = useState<Quiz | null>(null);
  const [busy, setBusy] = useState(false);

  // The Files page sends the student here to make a quiz from one file.
  const incomingFileId = (location.state as { fileId?: string } | null)?.fileId;
  useEffect(() => {
    if (!incomingFileId) return;
    setGenerate({ mode: 'files', fileId: incomingFileId });
    // Drop the state so a reload or Back does not reopen the dialog.
    navigate(location.pathname, { replace: true, state: null });
  }, [incomingFileId, location.pathname, navigate]);

  const sorted = useMemo(() => [...quizzes].sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '') || a.id.localeCompare(b.id)), [quizzes]);
  const filtered = useMemo(() => sorted.filter((quiz) => matchesFilters(quiz, filters)), [sorted, filters]);
  const visible = filtered.slice(0, visibleCount);
  const isFiltering = Boolean(filters.search.trim() || filters.category || filters.difficulty);

  const categoryFilterOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const quiz of quizzes) {
      const info = getCategoryInfo(quiz.category);
      if (info && quiz.category) seen.set(quiz.category, info.name);
    }
    // Keep the chosen filter selectable even when no quiz has it any more.
    if (filters.category && !seen.has(filters.category)) seen.set(filters.category, getCategoryInfo(filters.category)?.name ?? filters.category);
    return [{ value: '', label: 'All categories' }, ...[...seen].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label))];
  }, [quizzes, filters.category]);

  const updateFilters = (patch: Partial<QuizFilters>) => {
    setFilters((current) => ({ ...DEFAULT_FILTERS, ...current, ...patch }));
    setVisibleCount(PAGE_SIZE);
  };

  const handleStart = (quiz: Quiz) => {
    const blocker = startBlocker(quiz);
    if (blocker) {
      toast.error(blocker, { id: `start-blocked-${quiz.id}` });
      return;
    }
    navigate(`/quiz/${quiz.id}/take`);
  };

  const handleEdit = (quiz: Quiz) => navigate(`/quiz/${quiz.id}/edit`);

  const openGenerate = (mode: QuizGenerationMode) => {
    setShowCreateOptions(false);
    setGenerate({ mode, fileId: null });
  };

  const submitRename = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!renaming || busy) return;
    const title = renaming.title.trim();
    if (!title) return;
    const description = renaming.description.trim();
    setBusy(true);
    try {
      await sync.quizzes.update(renaming.quiz.id, { title, description: description === '' ? null : description });
      setRenaming(null);
    } catch (error) {
      saveFailed(error);
    } finally {
      setBusy(false);
    }
  };

  const submitTags = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!tagging || busy) return;
    setBusy(true);
    try {
      await sync.quizzes.update(tagging.quiz.id, {
        tags: normalizeTags(tagging.tags),
        category: tagging.category === '' ? null : tagging.category,
        // "No difficulty" is null — never an empty string.
        difficulty: isQuizDifficulty(tagging.difficulty) ? tagging.difficulty : null,
      });
      setTagging(null);
    } catch (error) {
      saveFailed(error);
    } finally {
      setBusy(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleting || busy) return;
    setBusy(true);
    try {
      await sync.quizzes.remove(deleting.id);
      // The attempt and editor drafts of a deleted quiz have nothing to return to.
      void sync.drafts.remove(`quiz-take:${deleting.id}`).catch(() => {});
      void sync.drafts.remove(`quiz-edit:${deleting.id}`).catch(() => {});
      setDeleting(null);
    } catch (error) {
      saveFailed(error);
    } finally {
      setBusy(false);
    }
  };

  const submitImport = async (event: React.FormEvent) => {
    event.preventDefault();
    const id = importId.trim();
    if (!id || importing || !online) return;
    setImporting(true);
    try {
      // The server saves the imported quiz; sync brings it to this device.
      await quizService.importQuiz(id);
      sync.requestSync();
      toast.success('Quiz imported');
      setShowImport(false);
      setImportId('');
    } catch {
      // The API client has already shown the server's reason.
    } finally {
      setImporting(false);
    }
  };

  const createOptions: Array<{ key: string; title: string; hint: string; icon: typeof Brain; tint: string; onClick: () => void; needsConnection?: boolean }> = [
    { key: 'files', title: 'From files', hint: 'Generate from your documents', icon: FileText, tint: 'bg-pg-indigo/20', onClick: () => openGenerate('files'), needsConnection: true },
    { key: 'topic', title: 'From a topic', hint: 'Generate from any subject', icon: Sparkles, tint: 'bg-pg-coral/20', onClick: () => openGenerate('topic'), needsConnection: true },
    { key: 'notes', title: 'From notes', hint: 'Paste notes and generate', icon: NotebookPen, tint: 'bg-pg-lilac/30', onClick: () => openGenerate('notes'), needsConnection: true },
    {
      key: 'manual',
      title: 'Write it yourself',
      hint: 'Type your own questions — works offline',
      icon: PenLine,
      tint: 'bg-pg-teal/20',
      onClick: () => {
        setShowCreateOptions(false);
        navigate('/quiz/create/manual');
      },
    },
    {
      key: 'import',
      title: 'Import by ID',
      hint: 'Add a quiz someone shared',
      icon: Download,
      tint: 'bg-pg-yellow/20',
      onClick: () => {
        setShowCreateOptions(false);
        setShowImport(true);
      },
      needsConnection: true,
    },
  ];

  return (
    <div className="mx-auto w-full min-w-0 max-w-7xl" data-testid="quizzes-page">
      <ConflictBanner scope="quizzes" />

      {/* Header */}
      <div className="mb-4 rounded-2xl border-3 border-pg-navy bg-pg-surface p-4 shadow-clay-coral sm:mb-6 sm:p-6">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 className="font-heading text-2xl text-pg-navy sm:text-3xl">My Quizzes</h1>
            <p className="font-body text-pg-text-secondary">Test your knowledge and track your progress</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button type="button" onClick={() => setShowImport(true)} className={secondaryButton} aria-label="Import a quiz">
              <Download aria-hidden="true" className="h-5 w-5" />
              <span className="hidden sm:inline">Import</span>
            </button>
            <button type="button" data-testid="quiz-create-open" onClick={() => setShowCreateOptions(true)} className={primaryButton} aria-label="Create a quiz">
              <Plus aria-hidden="true" className="h-5 w-5" />
              <span className="hidden sm:inline">Create</span>
            </button>
          </div>
        </div>
      </div>

      {/* Search, filters, view */}
      <div className="mb-4 grid min-w-0 grid-cols-1 gap-3 sm:mb-6 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_12rem_12rem_auto]">
        <div className="relative min-w-0 sm:col-span-2 lg:col-span-1">
          <Search aria-hidden="true" className="pointer-events-none absolute left-3.5 top-1/2 h-5 w-5 -translate-y-1/2 text-pg-text-secondary" />
          <input
            type="search"
            data-testid="quiz-search"
            aria-label="Search quizzes"
            placeholder="Search quizzes, tags or categories"
            value={filters.search}
            disabled={!filtersReady}
            onChange={(event) => updateFilters({ search: event.target.value })}
            className={cn(fieldClass, 'pl-11')}
          />
        </div>
        <Select
          data-testid="quiz-filter-category"
          aria-label="Filter by category"
          value={filters.category}
          disabled={!filtersReady}
          onChange={(event) => updateFilters({ category: event.target.value })}
          options={categoryFilterOptions}
        />
        <Select
          data-testid="quiz-filter-difficulty"
          aria-label="Filter by difficulty"
          value={filters.difficulty}
          disabled={!filtersReady}
          onChange={(event) => updateFilters({ difficulty: event.target.value })}
          options={[{ value: '', label: 'All difficulties' }, ...DIFFICULTY_OPTIONS]}
        />
        <div role="group" aria-label="View" className="flex items-center gap-1 justify-self-start rounded-xl border-2 border-pg-navy bg-pg-surface p-1 sm:col-span-2 lg:col-span-1">
          {(['grid', 'list'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              data-testid={`quiz-view-${mode}`}
              aria-pressed={filters.viewMode === mode}
              aria-label={mode === 'grid' ? 'Grid view' : 'List view'}
              title={mode === 'grid' ? 'Grid view' : 'List view'}
              disabled={!filtersReady}
              onClick={() => updateFilters({ viewMode: mode })}
              className={cn('rounded-lg p-2.5 transition-colors', filters.viewMode === mode ? 'bg-pg-navy text-white' : 'text-pg-navy hover:bg-pg-cream')}
            >
              {mode === 'grid' ? <Grid aria-hidden="true" className="h-4 w-4" /> : <List aria-hidden="true" className="h-4 w-4" />}
            </button>
          ))}
        </div>
      </div>

      {/* List */}
      {loading ? (
        <div className="py-16 text-center" data-testid="quizzes-loading">
          <Brain aria-hidden="true" className="mx-auto mb-3 h-10 w-10 animate-pulse text-pg-indigo" />
          <p className="font-body text-pg-text-secondary">Loading quizzes…</p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="py-16 text-center" data-testid="quizzes-empty">
          <Brain aria-hidden="true" className="mx-auto mb-4 h-12 w-12 text-pg-indigo" />
          <h2 className="mb-2 font-heading text-xl text-pg-navy">{isFiltering ? 'No quizzes match' : 'No quizzes yet'}</h2>
          <p className="mx-auto mb-6 max-w-md font-body text-pg-text-secondary">
            {isFiltering ? 'Try a different search or clear the filters.' : 'Generate a quiz with AI, or write your own questions.'}
          </p>
          {isFiltering ? (
            <button type="button" onClick={() => updateFilters({ search: '', category: '', difficulty: '' })} className={secondaryButton}>
              Clear filters
            </button>
          ) : (
            <button type="button" onClick={() => setShowCreateOptions(true)} className={primaryButton}>
              <Plus aria-hidden="true" className="h-5 w-5" />
              Create your first quiz
            </button>
          )}
        </div>
      ) : (
        <>
          <div
            data-testid="quiz-list"
            data-view={filters.viewMode}
            className={cn('grid min-w-0 gap-4', filters.viewMode === 'grid' ? 'grid-cols-1 sm:gap-5 md:grid-cols-2 xl:grid-cols-3' : 'grid-cols-1')}
          >
            {visible.map((quiz, index) => (
              <QuizCard
                key={quiz.id}
                quiz={quiz}
                index={index}
                viewMode={filters.viewMode}
                online={online}
                onStart={handleStart}
                onEdit={handleEdit}
                onDelete={setDeleting}
                onRename={(q) => setRenaming({ quiz: q, title: q.title, description: q.description ?? '' })}
                onUpdateTags={(q) => setTagging({ quiz: q, tags: q.tags ?? [], category: q.category ?? '', difficulty: q.difficulty ?? '' })}
              />
            ))}
          </div>
          {filtered.length > visibleCount && (
            <div className="mt-6 flex justify-center">
              <button type="button" onClick={() => setVisibleCount((count) => count + PAGE_SIZE)} className={secondaryButton}>
                Show more ({filtered.length - visibleCount} remaining)
              </button>
            </div>
          )}
        </>
      )}

      {/* Create options */}
      <Modal isOpen={showCreateOptions} onClose={() => setShowCreateOptions(false)} title="Create a quiz" testId="quiz-create-options">
        <div className="space-y-2">
          {createOptions.map(({ key, title, hint, icon: Icon, tint, onClick, needsConnection }) => (
            <button
              key={key}
              type="button"
              data-testid={`quiz-create-${key}`}
              onClick={onClick}
              disabled={needsConnection && !online}
              className="flex w-full min-w-0 items-center gap-3 rounded-xl border-2 border-[color:var(--pg-border)] bg-pg-surface p-3 text-left transition-colors hover:bg-pg-cream disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span className={cn('flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border-2 border-pg-navy', tint)}>
                <Icon aria-hidden="true" className="h-5 w-5 text-pg-navy" />
              </span>
              <span className="min-w-0">
                <span className="block font-heading text-pg-navy">{title}</span>
                <span className="block text-sm font-body text-pg-text-secondary">{hint}</span>
              </span>
            </button>
          ))}
          {!online && <OfflineNotice feature="Generating or importing a quiz" className="mt-3" />}
        </div>
      </Modal>

      <QuizGenerationModal
        isOpen={generate !== null}
        onClose={() => setGenerate(null)}
        preselectedFileId={generate?.fileId ?? null}
        defaultMode={generate?.mode ?? 'topic'}
      />

      {/* Import */}
      <Modal
        isOpen={showImport}
        onClose={() => {
          if (!importing) setShowImport(false);
        }}
        title="Import a quiz"
        description="Enter the quiz ID that was shared with you."
        testId="quiz-import-dialog"
      >
        <form onSubmit={submitImport} className="space-y-4">
          <input
            type="text"
            data-autofocus
            aria-label="Quiz ID"
            placeholder="Quiz ID"
            value={importId}
            onChange={(event) => setImportId(event.target.value)}
            className={fieldClass}
          />
          {!online && <OfflineNotice feature="Importing a quiz" />}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <button type="button" onClick={() => setShowImport(false)} disabled={importing} className={secondaryButton}>
              Cancel
            </button>
            <button type="submit" disabled={!importId.trim() || importing || !online} className={primaryButton}>
              {importing ? 'Importing…' : 'Import'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Rename */}
      <Modal isOpen={renaming !== null} onClose={() => setRenaming(null)} title="Rename quiz" testId="quiz-rename-dialog">
        {renaming && (
          <form onSubmit={submitRename} className="space-y-3">
            <div>
              <label htmlFor="rename-title" className="mb-1 block text-sm font-heading text-pg-navy">
                Title
              </label>
              <input
                id="rename-title"
                type="text"
                data-autofocus
                data-testid="rename-title-input"
                value={renaming.title}
                maxLength={300}
                onChange={(event) => setRenaming({ ...renaming, title: event.target.value })}
                className={fieldClass}
              />
            </div>
            <div>
              <label htmlFor="rename-description" className="mb-1 block text-sm font-heading text-pg-navy">
                Description <span className="font-body font-normal text-pg-text-secondary">(optional)</span>
              </label>
              <textarea
                id="rename-description"
                value={renaming.description}
                maxLength={2000}
                onChange={(event) => setRenaming({ ...renaming, description: event.target.value })}
                rows={3}
                className={cn(fieldClass, 'resize-y')}
              />
            </div>
            <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:justify-end">
              <button type="button" onClick={() => setRenaming(null)} className={secondaryButton}>
                Cancel
              </button>
              <button type="submit" data-testid="rename-save" disabled={!renaming.title.trim() || busy} className={primaryButton}>
                Save
              </button>
            </div>
          </form>
        )}
      </Modal>

      {/* Tags, category, difficulty */}
      <Modal isOpen={tagging !== null} onClose={() => setTagging(null)} title="Tags and category" testId="quiz-tags-dialog">
        {tagging && (
          <form onSubmit={submitTags} className="space-y-4">
            <div>
              <label htmlFor="tags-category" className="mb-1 block text-sm font-heading text-pg-navy">
                Category
              </label>
              <Select
                id="tags-category"
                data-testid="tags-category-select"
                value={tagging.category}
                onChange={(event) => setTagging({ ...tagging, category: event.target.value })}
                options={[{ value: '', label: 'No category' }, ...categoryOptions(tagging.category)]}
              />
            </div>
            <div>
              <label htmlFor="tags-difficulty" className="mb-1 block text-sm font-heading text-pg-navy">
                Difficulty
              </label>
              <Select
                id="tags-difficulty"
                data-testid="tags-difficulty-select"
                value={tagging.difficulty}
                onChange={(event) => setTagging({ ...tagging, difficulty: event.target.value })}
                options={[{ value: '', label: 'No difficulty' }, ...DIFFICULTY_OPTIONS]}
              />
            </div>
            <div>
              <label htmlFor="tags-input" className="mb-1 block text-sm font-heading text-pg-navy">
                Tags
              </label>
              <TagsInput id="tags-input" testId="tags-input" value={tagging.tags} onChange={(tags) => setTagging((current) => (current ? { ...current, tags } : current))} />
            </div>
            <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:justify-end">
              <button type="button" onClick={() => setTagging(null)} className={secondaryButton}>
                Cancel
              </button>
              <button type="submit" data-testid="tags-save" disabled={busy} className={primaryButton}>
                Save
              </button>
            </div>
          </form>
        )}
      </Modal>

      {/* Delete */}
      <Modal isOpen={deleting !== null} onClose={() => setDeleting(null)} title="Delete quiz" testId="quiz-delete-dialog">
        {deleting && (
          <div className="space-y-4">
            <p className="font-body text-pg-text [overflow-wrap:anywhere]">
              Delete &ldquo;{deleting.title}&rdquo;? It will be removed from all your devices.
            </p>
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <button type="button" data-autofocus onClick={() => setDeleting(null)} className={secondaryButton}>
                Cancel
              </button>
              <button
                type="button"
                data-testid="quiz-delete-confirm"
                onClick={confirmDelete}
                disabled={busy}
                className="inline-flex items-center justify-center rounded-xl border-2 border-pg-coral bg-pg-coral px-4 py-2.5 font-heading text-white transition-colors hover:bg-pg-coral/90 disabled:opacity-50"
              >
                Delete
              </button>
            </div>
          </div>
        )}
      </Modal>
      <SectionHistoryLink section="quizzes" />
    </div>
  );
};
