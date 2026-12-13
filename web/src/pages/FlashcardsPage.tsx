import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { BookOpen, Download, FileText, Grid, List, PenLine, Plus, Search, Sparkles } from 'lucide-react';
import toast from 'react-hot-toast';
import { useLocation, useNavigate } from 'react-router-dom';
import { clearResumeItem, sync, useDecks, useDraft, useOnline, type Deck } from '@/sync';
import { ConflictBanner } from '@/components/sync/ConflictBanner';
import { SectionHistoryLink } from '@/components/sync/SectionHistoryLink';
import { OfflineNotice } from '@/components/sync/OfflineNotice';
import { Select } from '@/components/ui/Select';
import { ShareModal } from '@/components/common/ShareModal';
import { Dialog } from '@/components/flashcards/Dialog';
import { FlashcardDeckCard } from '@/components/flashcards/FlashcardDeckCard';
import { FlashcardGenerationModal } from '@/components/flashcards/FlashcardGenerationModal';
import { categoryLabel } from '@/components/flashcards/deckCategories';
import { deckEditDraftKey } from '@/components/flashcards/editor/DeckEditorSession';
import { reviewDraftKey } from '@/components/flashcards/study/reviewPosition';
import { studyDraftKey } from '@/components/flashcards/study/studySession';
import { flashcardService, parseShareId } from '@/services/flashcard.service';
import { pdfService } from '@/services/pdf.service';
import { cn } from '@/lib/utils';

interface DeckFilters {
  search: string;
  view: 'grid' | 'list';
  /** '' means every category. */
  category: string;
  /** '' means every tag. */
  tag: string;
}

const DEFAULT_FILTERS: DeckFilters = { search: '', view: 'grid', category: '', tag: '' };
const PAGE_SIZE = 12;

type GenerateMode = 'topic' | 'files' | 'notes';

interface CreateOptionProps {
  testId: string;
  icon: React.ReactNode;
  title: string;
  description: string;
  disabled?: boolean;
  onSelect: () => void;
}

function CreateOption({ testId, icon, title, description, disabled, onSelect }: CreateOptionProps) {
  return (
    <button
      type="button"
      data-testid={testId}
      disabled={disabled}
      onClick={onSelect}
      className="flex w-full min-w-0 items-center gap-4 rounded-xl border-2 border-pg-navy bg-pg-surface p-4 text-left transition-colors hover:bg-pg-cream disabled:cursor-not-allowed disabled:opacity-50"
    >
      <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border-2 border-pg-navy bg-pg-cream text-pg-navy">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block font-heading text-pg-navy">{title}</span>
        <span className="block font-body text-sm text-pg-text-secondary">{description}</span>
      </span>
    </button>
  );
}

export const FlashcardsPage: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const decks = useDecks();
  const online = useOnline();
  const filters = useDraft<DeckFilters>('filters:flashcards', DEFAULT_FILTERS);
  const { search, view, category, tag } = { ...DEFAULT_FILTERS, ...filters.value };
  const setFilter = filters.setValue;

  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [showCreateOptions, setShowCreateOptions] = useState(false);
  const [generate, setGenerate] = useState<{ mode: GenerateMode; fileId: string | null } | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [importId, setImportId] = useState('');
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<Deck | null>(null);
  const [newName, setNewName] = useState('');
  const [deleting, setDeleting] = useState<Deck | null>(null);
  const [sharing, setSharing] = useState<Deck | null>(null);
  const [exportingId, setExportingId] = useState<string | null>(null);

  // Arriving from the Files page with a file to generate from.
  useEffect(() => {
    const fileId = (location.state as { fileId?: string } | null)?.fileId;
    if (fileId) {
      setGenerate({ mode: 'files', fileId });
      // Clear the state so a refresh does not reopen the dialog.
      window.history.replaceState({}, document.title);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const sortedDecks = useMemo(
    () =>
      decks.data
        .map((deck, index) => ({ deck, index }))
        .sort((a, b) => (b.deck.createdAt || '').localeCompare(a.deck.createdAt || '') || a.index - b.index)
        .map(({ deck }) => deck),
    [decks.data],
  );

  const categories = useMemo(
    () => [...new Set(sortedDecks.map((deck) => deck.category).filter((value): value is string => !!value))].sort(),
    [sortedDecks],
  );
  const tags = useMemo(
    () => [...new Set(sortedDecks.flatMap((deck) => deck.tags ?? []))].sort((a, b) => a.localeCompare(b)),
    [sortedDecks],
  );

  const filteredDecks = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return sortedDecks.filter((deck) => {
      if (category && deck.category !== category) return false;
      if (tag && !(deck.tags ?? []).includes(tag)) return false;
      if (!needle) return true;
      return (
        (deck.name || '').toLowerCase().includes(needle) ||
        (deck.tags ?? []).some((value) => value.toLowerCase().includes(needle))
      );
    });
  }, [sortedDecks, search, category, tag]);

  const hasFilters = search.trim() !== '' || category !== '' || tag !== '';

  const updateFilter = useCallback(
    (patch: Partial<DeckFilters>) => {
      setFilter((previous) => ({ ...DEFAULT_FILTERS, ...previous, ...patch }));
      setVisibleCount(PAGE_SIZE);
    },
    [setFilter],
  );

  const handleStart = useCallback((deck: Deck) => navigate(`/flashcards/${deck.id}/study`), [navigate]);
  const handleEdit = useCallback((deck: Deck) => navigate(`/flashcards/${deck.id}/edit`), [navigate]);
  const handleBrowse = useCallback((deck: Deck) => navigate(`/flashcards/${deck.id}/review`), [navigate]);

  const handleRename = useCallback((deck: Deck) => {
    setRenaming(deck);
    setNewName(deck.name || '');
  }, []);

  const submitRename = async () => {
    const name = newName.trim();
    if (!renaming || !name || name === renaming.name) return;
    try {
      await sync.decks.update(renaming.id, { name });
      setRenaming(null);
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : "Couldn't rename the deck");
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    const { id } = deleting;
    try {
      await sync.decks.remove(id);
      // Whatever was half-done in this deck goes with it.
      clearResumeItem('flashcards', id);
      void Promise.allSettled([
        sync.drafts.remove(deckEditDraftKey(id)),
        sync.drafts.remove(studyDraftKey(id)),
        sync.drafts.remove(reviewDraftKey(id)),
      ]);
      toast.success('Deck deleted');
      setDeleting(null);
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : "Couldn't delete the deck");
    }
  };

  const handleExport = useCallback(async (deck: Deck) => {
    setExportingId(deck.id);
    try {
      const cards = await sync.cards.list(deck.id);
      const blob = await pdfService.generatePDF({
        content: JSON.stringify({
          title: deck.name,
          cards: cards.map((card) => ({ front: card.question, back: card.answer })),
        }),
        type: 'flashcards',
        title: deck.name,
      });
      pdfService.downloadPDF(blob, `flashcards-${(deck.name || 'deck').toLowerCase().replace(/\s+/g, '-')}.pdf`);
      toast.success('PDF downloaded');
    } catch {
      toast.error('Failed to export PDF');
    } finally {
      setExportingId(null);
    }
  }, []);

  const closeImport = () => {
    setShowImport(false);
    setImportId('');
    setImportError(null);
  };

  const submitImport = async () => {
    const shareId = parseShareId(importId);
    if (!shareId) {
      setImportError('Paste the link or the ID of the deck that was shared with you.');
      return;
    }
    setImporting(true);
    setImportError(null);
    try {
      await flashcardService.importDeck(shareId);
      // The imported deck lives on the server; sync brings it to this device.
      sync.requestSync();
      toast.success('Deck imported');
      closeImport();
    } catch {
      setImportError('That deck could not be imported. Check the link or ID and try again.');
    } finally {
      setImporting(false);
    }
  };

  const openGenerate = (mode: GenerateMode) => {
    setShowCreateOptions(false);
    setGenerate({ mode, fileId: null });
  };

  const shown = filteredDecks.slice(0, visibleCount);
  const remaining = filteredDecks.length - shown.length;

  return (
    <div className="mx-auto w-full min-w-0 max-w-7xl px-0 py-2 sm:px-2 sm:py-4" data-testid="flashcards-page">
      {/* Header */}
      <div className="mb-4 rounded-2xl border-3 border-pg-navy bg-pg-surface p-4 shadow-clay-coral sm:mb-6 sm:p-6">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 className="font-heading text-2xl text-pg-navy sm:text-3xl">My Flashcards</h1>
            <p className="font-body text-pg-text-secondary">Master any subject with spaced repetition</p>
          </div>

          <div className="flex shrink-0 items-center gap-2 sm:gap-3">
            <button
              type="button"
              data-testid="deck-import"
              onClick={() => setShowImport(true)}
              className="pg-btn pg-btn-outline pg-btn-sm"
            >
              <Download className="h-5 w-5" aria-hidden="true" />
              Import
            </button>
            <button
              type="button"
              data-testid="deck-create"
              onClick={() => setShowCreateOptions(true)}
              className="pg-btn pg-btn-coral pg-btn-sm"
            >
              <Plus className="h-5 w-5" aria-hidden="true" />
              Create
            </button>
          </div>
        </div>
      </div>

      <ConflictBanner scope="flashcards" />

      {/* Search, filters and view. Shown once the saved filters have been read, so they are never typed over. */}
      <div className="mb-4 flex min-w-0 flex-wrap items-stretch gap-3 sm:mb-6" data-testid="deck-filters">
        {filters.ready ? (
          <>
            <div className="relative min-w-0 flex-[1_1_16rem]">
              <Search className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-pg-text-secondary" aria-hidden="true" />
              <input
                type="search"
                data-testid="deck-search"
                aria-label="Search decks"
                placeholder="Search decks and tags…"
                value={search}
                onChange={(event) => updateFilter({ search: event.target.value })}
                className="w-full rounded-xl border-2 border-pg-border bg-pg-surface py-2.5 pl-12 pr-4 font-body text-pg-text placeholder:text-pg-text-secondary focus:border-pg-coral focus:outline-none"
              />
            </div>

            {categories.length > 0 && (
              <Select
                data-testid="deck-filter-category"
                aria-label="Filter by category"
                wrapperClassName="w-full sm:w-52"
                value={category}
                onChange={(event) => updateFilter({ category: event.target.value })}
              >
                <option value="">All categories</option>
                {categories.map((value) => (
                  <option key={value} value={value}>
                    {categoryLabel(value)}
                  </option>
                ))}
                {category && !categories.includes(category) && <option value={category}>{categoryLabel(category)}</option>}
              </Select>
            )}

            {tags.length > 0 && (
              <Select
                data-testid="deck-filter-tag"
                aria-label="Filter by tag"
                wrapperClassName="w-full sm:w-52"
                value={tag}
                onChange={(event) => updateFilter({ tag: event.target.value })}
              >
                <option value="">All tags</option>
                {tags.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
                {tag && !tags.includes(tag) && <option value={tag}>{tag}</option>}
              </Select>
            )}

            <div
              role="group"
              aria-label="View"
              className="flex shrink-0 items-center gap-1 rounded-xl border-2 border-pg-border bg-pg-surface p-1"
            >
              {(
                [
                  ['grid', Grid, 'Grid view'],
                  ['list', List, 'List view'],
                ] as const
              ).map(([mode, Icon, label]) => (
                <button
                  key={mode}
                  type="button"
                  data-testid={`view-${mode}`}
                  aria-label={label}
                  aria-pressed={view === mode}
                  title={label}
                  onClick={() => updateFilter({ view: mode })}
                  className={cn(
                    'flex h-10 w-10 items-center justify-center rounded-lg transition-colors',
                    view === mode ? 'bg-pg-teal text-white' : 'text-pg-text hover:bg-pg-cream',
                  )}
                >
                  <Icon className="h-4 w-4" aria-hidden="true" />
                </button>
              ))}
            </div>
          </>
        ) : (
          <div className="h-12 w-full rounded-xl border-2 border-pg-border/40 bg-pg-surface" aria-hidden="true" />
        )}
      </div>

      {/* Decks */}
      {decks.loading || !filters.ready ? (
        <div className="py-16 text-center" data-testid="decks-loading" role="status">
          <BookOpen className="mx-auto mb-3 h-10 w-10 animate-pulse text-pg-teal" aria-hidden="true" />
          <p className="font-body text-pg-text-secondary">Loading flashcard decks…</p>
        </div>
      ) : filteredDecks.length === 0 ? (
        <div className="py-16 text-center" data-testid="decks-empty">
          <BookOpen className="mx-auto mb-3 h-10 w-10 text-pg-teal" aria-hidden="true" />
          <h2 className="mb-2 font-heading text-xl text-pg-navy">
            {hasFilters ? 'No decks found' : 'No flashcard decks yet!'}
          </h2>
          <p className="mb-6 font-body text-pg-text-secondary">
            {hasFilters ? 'Try a different search or filter.' : 'Create your first deck to start studying.'}
          </p>
          {hasFilters ? (
            <button
              type="button"
              className="pg-btn pg-btn-outline"
              onClick={() => updateFilter({ search: '', category: '', tag: '' })}
            >
              Clear filters
            </button>
          ) : (
            <button type="button" className="pg-btn pg-btn-coral" onClick={() => setShowCreateOptions(true)}>
              <Plus className="h-5 w-5" aria-hidden="true" />
              Create your first deck
            </button>
          )}
        </div>
      ) : (
        <>
          <div
            data-testid="deck-list"
            data-view={view}
            className={cn(
              'grid min-w-0 gap-4 sm:gap-6',
              view === 'grid'
                ? 'grid-cols-1 md:grid-cols-2 xl:grid-cols-3'
                : // One readable column: Start and Edit stay full-width rows without becoming absurdly wide.
                  'mx-auto max-w-3xl grid-cols-1 sm:gap-4',
            )}
          >
            {shown.map((deck) => (
              <FlashcardDeckCard
                key={deck.id}
                deck={deck}
                viewMode={view}
                online={online}
                exporting={exportingId === deck.id}
                onStart={handleStart}
                onEdit={handleEdit}
                onBrowse={handleBrowse}
                onRename={handleRename}
                onShare={setSharing}
                onExport={handleExport}
                onDelete={setDeleting}
              />
            ))}
          </div>
          {remaining > 0 && (
            <div className="mt-8 flex justify-center">
              <button
                type="button"
                data-testid="decks-load-more"
                onClick={() => setVisibleCount((count) => count + PAGE_SIZE)}
                className="pg-btn pg-btn-outline"
              >
                Load more ({remaining} remaining)
              </button>
            </div>
          )}
        </>
      )}

      {/* Create options */}
      {showCreateOptions && (
        <Dialog title="Create flashcards" onClose={() => setShowCreateOptions(false)} widthClassName="max-w-lg" shadowClassName="shadow-clay-teal" testId="create-options">
          <div className="space-y-3">
            {!online && <OfflineNotice feature="Generating flashcards and importing" />}
            <CreateOption
              testId="create-manual"
              icon={<PenLine className="h-5 w-5" aria-hidden="true" />}
              title="Write your own"
              description="Type the questions and answers yourself. Works offline."
              onSelect={() => {
                setShowCreateOptions(false);
                navigate('/flashcards/create/manual');
              }}
            />
            <CreateOption
              testId="create-from-files"
              icon={<FileText className="h-5 w-5" aria-hidden="true" />}
              title="From files"
              description="Generate from your documents"
              disabled={!online}
              onSelect={() => openGenerate('files')}
            />
            <CreateOption
              testId="create-from-topic"
              icon={<Sparkles className="h-5 w-5" aria-hidden="true" />}
              title="From a topic or notes"
              description="Generate from a topic, or from notes you paste"
              disabled={!online}
              onSelect={() => openGenerate('topic')}
            />
            <CreateOption
              testId="create-import"
              icon={<Download className="h-5 w-5" aria-hidden="true" />}
              title="Import a shared deck"
              description="Use a link or ID someone sent you"
              disabled={!online}
              onSelect={() => {
                setShowCreateOptions(false);
                setShowImport(true);
              }}
            />
          </div>
        </Dialog>
      )}

      {/* Generate */}
      <FlashcardGenerationModal
        isOpen={generate !== null}
        onClose={() => setGenerate(null)}
        preselectedFileId={generate?.fileId ?? null}
        defaultMode={generate?.mode ?? 'topic'}
      />

      {/* Import */}
      {showImport && (
        <Dialog title="Import a flashcard deck" onClose={closeImport} shadowClassName="shadow-clay-yellow" testId="import-dialog">
          <p className="mb-4 font-body text-pg-text-secondary">
            Paste the link or the ID of a deck that was shared with you to add it to your library.
          </p>
          {!online && <OfflineNotice feature="Importing a deck" className="mb-4" />}
          <input
            type="text"
            data-testid="import-id-input"
            aria-label="Deck link or ID"
            placeholder="Deck link or ID"
            value={importId}
            onChange={(event) => setImportId(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && online && !importing) void submitImport();
            }}
            className="input-auth mb-2 w-full"
            autoFocus
          />
          {importError && (
            <p role="alert" className="mb-2 font-body text-sm text-pg-coral">
              {importError}
            </p>
          )}
          <div className="mt-4 flex flex-wrap justify-end gap-3">
            <button type="button" onClick={closeImport} className="pg-btn pg-btn-outline pg-btn-sm">
              Cancel
            </button>
            <button
              type="button"
              data-testid="import-submit"
              onClick={() => void submitImport()}
              disabled={!online || importing}
              className="pg-btn pg-btn-coral pg-btn-sm disabled:cursor-not-allowed disabled:opacity-50"
            >
              {importing ? 'Importing…' : 'Import'}
            </button>
          </div>
        </Dialog>
      )}

      {/* Rename */}
      {renaming && (
        <Dialog title="Rename deck" onClose={() => setRenaming(null)} testId="rename-dialog">
          <input
            type="text"
            data-testid="rename-input"
            aria-label="Deck name"
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void submitRename();
            }}
            className="input-auth w-full"
            autoFocus
          />
          <div className="mt-4 flex flex-wrap justify-end gap-3">
            <button type="button" onClick={() => setRenaming(null)} className="pg-btn pg-btn-outline pg-btn-sm">
              Cancel
            </button>
            <button
              type="button"
              data-testid="rename-submit"
              onClick={() => void submitRename()}
              disabled={!newName.trim() || newName.trim() === renaming.name}
              className="pg-btn pg-btn-coral pg-btn-sm disabled:cursor-not-allowed disabled:opacity-50"
            >
              Rename
            </button>
          </div>
        </Dialog>
      )}

      {/* Delete */}
      {deleting && (
        <Dialog title="Delete deck" onClose={() => setDeleting(null)} testId="delete-dialog">
          <p className="break-words font-body text-pg-text-secondary [overflow-wrap:anywhere]">
            Delete &ldquo;{deleting.name}&rdquo; and its {deleting.cardCount} {deleting.cardCount === 1 ? 'card' : 'cards'}?
          </p>
          <div className="mt-6 flex flex-wrap justify-end gap-3">
            <button type="button" onClick={() => setDeleting(null)} className="pg-btn pg-btn-outline pg-btn-sm">
              Cancel
            </button>
            <button
              type="button"
              data-testid="delete-confirm"
              onClick={() => void confirmDelete()}
              className="pg-btn pg-btn-coral pg-btn-sm"
            >
              Delete
            </button>
          </div>
        </Dialog>
      )}

      {/* Share */}
      <ShareModal
        isOpen={sharing !== null}
        onClose={() => setSharing(null)}
        contentType="flashcards"
        contentId={sharing?.id}
        title={sharing?.name ?? 'Untitled deck'}
      />
      <SectionHistoryLink section="flashcards" />
    </div>
  );
};
