import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  GitCompareArrows,
  GripVertical,
  Home,
  Loader2,
  Play,
  Plus,
  Redo2,
  Shuffle,
  Trash2,
  Undo2,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { useDeck, useDeckCards } from '@/sync';
import { ConflictBanner } from '@/components/sync/ConflictBanner';
import { Select } from '@/components/ui/Select';
import { TagsInput } from '@/components/flashcards/TagsInput';
import { categoryOptions } from '@/components/flashcards/deckCategories';
import { isBlankCard, type EditorCard } from '@/components/flashcards/editor/deckEditorModel';
import { useDeckEditor } from '@/components/flashcards/editor/useDeckEditor';
import { cn } from '@/lib/utils';

const ICON_BUTTON =
  'flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border-2 border-pg-border bg-pg-surface text-pg-text transition-colors hover:bg-pg-cream disabled:cursor-not-allowed disabled:opacity-40';

const TOOL_BUTTON =
  'inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-xl border-2 border-pg-navy bg-pg-surface px-3 font-heading text-sm font-semibold text-pg-text transition-colors hover:bg-pg-cream disabled:cursor-not-allowed disabled:opacity-40';

interface RowProps {
  card: EditorCard;
  index: number;
  total: number;
  toReview: boolean;
  dragging: boolean;
  dropTarget: boolean;
  onType: (cardId: string, field: 'question' | 'answer', value: string) => void;
  onBlur: () => void;
  onMove: (cardId: string, delta: -1 | 1) => void;
  onRemove: (cardId: string) => void;
  onDragStart: (cardId: string) => void;
  onDragOver: (index: number) => void;
  onDrop: (index: number) => void;
  onDragEnd: () => void;
}

/** One card. Memoized: typing in one row re-renders that row only, however long the deck is. */
const EditRow = memo(function EditRow({
  card,
  index,
  total,
  toReview,
  dragging,
  dropTarget,
  onType,
  onBlur,
  onMove,
  onRemove,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
}: RowProps) {
  const number = index + 1;
  return (
    <li
      data-testid="edit-row"
      data-card-id={card.id}
      data-index={index}
      onDragOver={(event) => {
        event.preventDefault();
        onDragOver(index);
      }}
      onDrop={(event) => {
        event.preventDefault();
        onDrop(index);
      }}
      className={cn(
        'min-w-0 rounded-2xl border-3 bg-pg-surface p-3 sm:p-4',
        dropTarget ? 'border-pg-teal' : 'border-pg-navy',
        dragging && 'opacity-50',
      )}
    >
      <div className="mb-3 flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            draggable
            role="img"
            aria-label={`Drag card ${number} to reorder`}
            title="Drag to reorder"
            onDragStart={(event) => {
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('text/plain', card.id);
              onDragStart(card.id);
            }}
            onDragEnd={onDragEnd}
            className="hidden h-10 w-8 shrink-0 cursor-grab items-center justify-center rounded-lg text-pg-text-secondary hover:bg-pg-cream active:cursor-grabbing sm:flex"
          >
            <GripVertical className="h-4 w-4" aria-hidden="true" />
          </span>
          <span className="shrink-0 font-body text-sm font-semibold text-pg-text-secondary">Card {number}</span>
          {toReview && (
            <span
              data-testid="card-to-review"
              className="inline-flex min-w-0 items-center gap-1 rounded-full border border-pg-border/40 bg-pg-cream px-2 py-0.5 font-body text-xs font-semibold text-pg-text"
            >
              <GitCompareArrows className="h-3 w-3 shrink-0" aria-hidden="true" />
              to review
            </span>
          )}
          {isBlankCard(card) && (
            <span className="truncate font-body text-xs text-pg-text-secondary" title="An empty card is saved once you type something">
              Saved once you type
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            data-testid="row-up"
            aria-label={`Move card ${number} up`}
            title="Move up"
            disabled={index === 0}
            onClick={() => onMove(card.id, -1)}
            className={ICON_BUTTON}
          >
            <ArrowUp className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            data-testid="row-down"
            aria-label={`Move card ${number} down`}
            title="Move down"
            disabled={index === total - 1}
            onClick={() => onMove(card.id, 1)}
            className={ICON_BUTTON}
          >
            <ArrowDown className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            data-testid="row-remove"
            aria-label={`Remove card ${number}`}
            title="Remove (Undo brings it back)"
            onClick={() => onRemove(card.id)}
            className={ICON_BUTTON}
          >
            <Trash2 className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="grid min-w-0 grid-cols-1 gap-3 md:grid-cols-2">
        <div className="min-w-0">
          <label htmlFor={`q-${card.id}`} className="mb-1 block font-body text-xs text-pg-text-secondary">
            Question / front
          </label>
          <textarea
            id={`q-${card.id}`}
            data-testid="card-question-input"
            value={card.question}
            onChange={(event) => onType(card.id, 'question', event.target.value)}
            onBlur={onBlur}
            placeholder="Enter question…"
            rows={3}
            className="input-auth w-full resize-y text-sm"
          />
        </div>
        <div className="min-w-0">
          <label htmlFor={`a-${card.id}`} className="mb-1 block font-body text-xs text-pg-text-secondary">
            Answer / back
          </label>
          <textarea
            id={`a-${card.id}`}
            data-testid="card-answer-input"
            value={card.answer}
            onChange={(event) => onType(card.id, 'answer', event.target.value)}
            onBlur={onBlur}
            placeholder="Enter answer…"
            rows={3}
            className="input-auth w-full resize-y text-sm"
          />
        </div>
      </div>
    </li>
  );
});

/**
 * Edit a deck: its name, category and tags, and its cards — add, edit,
 * remove, reorder, shuffle — with Undo and Redo. There is no Save button:
 * every change is saved to the device as it is made (see DeckEditorSession).
 */
export const FlashcardEditPage: React.FC = () => {
  const { id } = useParams<{ id: string }>();
  const deckId = id ?? '';
  const navigate = useNavigate();
  const deck = useDeck(id);
  const deckCards = useDeckCards(id);

  // Any change of the deck or its cards in the local store — this editor's
  // own saves, another tab, another device — makes the editor look again.
  const storeVersion = useMemo(() => ({}), [deck.data, deckCards.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const editor = useDeckEditor(id, !deck.loading && !deckCards.loading, storeVersion);
  const { state, type, commitTyping, moveCard, moveCardTo, removeCard, addCard, undo, redo, shuffle } = editor;

  const conflicted = useMemo(
    () => new Set(deckCards.data.filter((card) => card.conflictId).map((card) => card.id)),
    [deckCards.data],
  );

  const [dragId, setDragId] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [finishing, setFinishing] = useState(false);
  const listRef = useRef<HTMLOListElement>(null);
  const focusCardId = useRef<string | null>(null);

  // Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z (or Ctrl+Y), also while typing in a
  // field: the editor's undo knows about the whole deck, the browser's only
  // about one text box.
  useEffect(() => {
    if (editor.status !== 'ready') return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      if ((event.target as HTMLElement | null)?.closest?.('[role="dialog"]')) return;
      const key = event.key.toLowerCase();
      if (key === 'z') {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
      } else if (key === 'y' && !event.shiftKey) {
        event.preventDefault();
        redo();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [editor.status, undo, redo]);

  // A new card gets the cursor.
  useEffect(() => {
    const cardId = focusCardId.current;
    if (!cardId) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(cardId)}"]`);
    if (!row) return;
    focusCardId.current = null;
    row.scrollIntoView?.({ block: 'nearest' });
    row.querySelector<HTMLTextAreaElement>('textarea')?.focus();
  }, [state.cards]);

  const handleAdd = useCallback(() => {
    const cardId = addCard();
    if (cardId) focusCardId.current = cardId;
  }, [addCard]);

  const handleType = useCallback(
    (cardId: string, field: 'question' | 'answer', value: string) => type({ kind: 'card', cardId, field }, value),
    [type],
  );
  const handleDragStart = useCallback((cardId: string) => setDragId(cardId), []);
  const handleDragOver = useCallback((index: number) => setDropIndex(index), []);
  const handleDragEnd = useCallback(() => {
    setDragId(null);
    setDropIndex(null);
  }, []);
  const handleDrop = useCallback(
    (index: number) => {
      if (dragId) moveCardTo(dragId, index);
      setDragId(null);
      setDropIndex(null);
    },
    [dragId, moveCardTo],
  );

  const handleDone = async () => {
    setFinishing(true);
    try {
      if (await editor.finish()) navigate('/flashcards');
      else toast.error('Some changes are not saved yet. They are kept here — try again in a moment.');
    } finally {
      setFinishing(false);
    }
  };

  if (deck.loading || deckCards.loading || editor.status === 'loading') {
    return <div data-testid="edit-loading" aria-busy="true" className="min-h-[40vh]" />;
  }

  if (editor.status === 'missing') {
    return (
      <div className="mx-auto w-full min-w-0 max-w-3xl px-0 py-2 sm:px-2 sm:py-6" data-testid="edit-missing">
        <div className="rounded-2xl border-3 border-pg-navy bg-pg-surface p-5 text-center shadow-clay-teal sm:p-8">
          <h1 className="mb-2 font-heading text-2xl text-pg-navy">This deck isn&rsquo;t here</h1>
          <p className="mb-6 font-body text-pg-text-secondary">It may have been deleted, or it has not reached this device yet.</p>
          <button type="button" onClick={() => navigate('/flashcards')} className="pg-btn pg-btn-outline justify-center">
            <Home className="h-5 w-5" aria-hidden="true" />
            Back to decks
          </button>
        </div>
      </div>
    );
  }

  const nameMissing = state.name.trim() === '';
  const saveState = editor.error ? 'error' : editor.saving ? 'saving' : 'saved';

  return (
    <div className="mx-auto w-full min-w-0 max-w-5xl px-0 py-2 sm:px-2 sm:py-4" data-testid="deck-edit-page" data-deck-id={deckId}>
      {/* Header */}
      <div className="mb-4 flex min-w-0 items-center gap-3 rounded-2xl border-3 border-pg-navy bg-pg-surface p-4 shadow-clay-coral sm:p-6">
        <button type="button" aria-label="Back to decks" title="Back to decks" onClick={() => navigate('/flashcards')} className={ICON_BUTTON}>
          <ArrowLeft className="h-5 w-5" aria-hidden="true" />
        </button>
        <div className="min-w-0 flex-1">
          <h1 className="font-heading text-2xl font-bold text-pg-navy">Edit deck</h1>
          <p className="font-body text-sm text-pg-text-secondary">Changes are saved as you make them.</p>
        </div>
        <button
          type="button"
          data-testid="edit-study"
          onClick={() => navigate(`/flashcards/${deckId}/study`)}
          className="pg-btn pg-btn-outline pg-btn-sm hidden sm:inline-flex"
        >
          <Play className="h-4 w-4" aria-hidden="true" />
          Study
        </button>
      </div>

      <ConflictBanner scope={{ deckId }} />

      {/* Deck details */}
      <div className="mb-4 rounded-2xl border-3 border-pg-navy bg-pg-surface p-4 shadow-clay-teal sm:p-6">
        <div className="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <div className="min-w-0">
            <label htmlFor="deck-edit-name" className="mb-2 block font-body text-sm font-medium text-pg-navy">
              Deck name
            </label>
            <input
              id="deck-edit-name"
              type="text"
              data-testid="deck-name-input"
              value={state.name}
              maxLength={200}
              onChange={(event) => type({ kind: 'name' }, event.target.value)}
              onBlur={commitTyping}
              aria-invalid={nameMissing}
              className={cn('input-auth w-full', nameMissing && 'border-red-500')}
            />
            {nameMissing && (
              <p role="alert" className="mt-1 font-body text-sm text-pg-coral">
                A deck needs a name. The last saved name is kept until you type one.
              </p>
            )}
          </div>
          <div className="min-w-0">
            <label htmlFor="deck-edit-category" className="mb-2 block font-body text-sm font-medium text-pg-navy">
              Category
            </label>
            <Select
              id="deck-edit-category"
              data-testid="deck-category-select"
              value={state.category ?? ''}
              onChange={(event) => editor.setCategory(event.target.value || null)}
            >
              <option value="">No category</option>
              {categoryOptions(state.category).map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
          </div>
        </div>
        <TagsInput className="mt-4" testId="deck-tags-input" tags={state.tags} onChange={editor.setTags} />
      </div>

      {/* Toolbar */}
      <div
        role="toolbar"
        aria-label="Edit cards"
        data-testid="edit-toolbar"
        className="sticky top-[4.5rem] z-20 mb-4 flex min-w-0 flex-wrap items-center gap-2 rounded-2xl border-3 border-pg-navy bg-pg-surface p-2 shadow-clay-yellow sm:p-3"
      >
        <button type="button" data-testid="edit-add" onClick={handleAdd} className={cn(TOOL_BUTTON, 'bg-pg-coral text-white hover:bg-pg-coral')}>
          <Plus className="h-4 w-4" aria-hidden="true" />
          Add
        </button>
        <button type="button" data-testid="edit-shuffle" onClick={shuffle} disabled={state.cards.length < 2} className={TOOL_BUTTON}>
          <Shuffle className="h-4 w-4" aria-hidden="true" />
          Shuffle
        </button>
        <button
          type="button"
          data-testid="edit-undo"
          onClick={undo}
          disabled={!editor.canUndo}
          title="Undo (Ctrl+Z)"
          className={TOOL_BUTTON}
        >
          <Undo2 className="h-4 w-4" aria-hidden="true" />
          Undo
        </button>
        <button
          type="button"
          data-testid="edit-redo"
          onClick={redo}
          disabled={!editor.canRedo}
          title="Redo (Ctrl+Shift+Z)"
          className={TOOL_BUTTON}
        >
          <Redo2 className="h-4 w-4" aria-hidden="true" />
          Redo
        </button>

        <span
          role="status"
          aria-live="polite"
          data-testid="edit-save-status"
          data-state={saveState}
          title={editor.error ?? undefined}
          className="ml-auto inline-flex min-w-0 items-center gap-1.5 px-1 font-body text-sm text-pg-text-secondary"
        >
          {saveState === 'error' ? (
            <>
              <AlertTriangle className="h-4 w-4 shrink-0 text-pg-coral" aria-hidden="true" />
              <span className="truncate">Couldn&rsquo;t save — retrying</span>
              <button type="button" onClick={editor.retry} className="shrink-0 font-semibold text-pg-text underline">
                Retry now
              </button>
            </>
          ) : saveState === 'saving' ? (
            <>
              <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
              Saving…
            </>
          ) : (
            <>
              <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
              Saved
            </>
          )}
        </span>
        <button
          type="button"
          data-testid="edit-done"
          onClick={() => void handleDone()}
          disabled={finishing}
          className={cn(TOOL_BUTTON, 'bg-pg-teal text-white hover:bg-pg-teal')}
        >
          Done
        </button>
      </div>

      {/* Cards */}
      {state.cards.length === 0 ? (
        <p data-testid="edit-empty" className="mb-4 rounded-2xl border-3 border-dashed border-pg-border bg-pg-surface p-6 text-center font-body text-pg-text-secondary">
          This deck has no cards yet. Use Add to write the first one.
        </p>
      ) : (
        <ol ref={listRef} className="mb-4 space-y-3" data-testid="edit-rows" data-count={state.cards.length}>
          {state.cards.map((card, index) => (
            <EditRow
              key={card.id}
              card={card}
              index={index}
              total={state.cards.length}
              toReview={conflicted.has(card.id)}
              dragging={dragId === card.id}
              dropTarget={dragId !== null && dropIndex === index && dragId !== card.id}
              onType={handleType}
              onBlur={commitTyping}
              onMove={moveCard}
              onRemove={removeCard}
              onDragStart={handleDragStart}
              onDragOver={handleDragOver}
              onDrop={handleDrop}
              onDragEnd={handleDragEnd}
            />
          ))}
        </ol>
      )}

      <button
        type="button"
        data-testid="edit-add-end"
        onClick={handleAdd}
        className="flex w-full items-center justify-center gap-2 rounded-2xl border-3 border-dashed border-pg-border bg-pg-surface p-4 font-body text-pg-text transition-colors hover:bg-pg-cream"
      >
        <Plus className="h-5 w-5" aria-hidden="true" />
        Add card
      </button>
    </div>
  );
};
