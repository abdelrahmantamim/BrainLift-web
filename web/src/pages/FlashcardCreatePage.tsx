import React, { useState } from 'react';
import { ArrowDown, ArrowLeft, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { sync, useDraft } from '@/sync';
import { Select } from '@/components/ui/Select';
import { TagsInput } from '@/components/flashcards/TagsInput';
import { DECK_CATEGORIES } from '@/components/flashcards/deckCategories';
import { cn } from '@/lib/utils';

interface CardEntry {
  /** Stable identity of the row while the form is open (not the card's id). */
  key: string;
  question: string;
  answer: string;
}

interface CreateDraft {
  v: 1;
  name: string;
  category: string;
  tags: string[];
  cards: CardEntry[];
}

let rowCounter = 0;
const newRow = (): CardEntry => {
  rowCounter += 1;
  return { key: `${Date.now().toString(36)}-${rowCounter}`, question: '', answer: '' };
};

const INITIAL: CreateDraft = { v: 1, name: '', category: 'general', tags: [], cards: [newRow(), newRow()] };

function isCreateDraft(value: unknown): value is CreateDraft {
  if (typeof value !== 'object' || value === null) return false;
  const draft = value as CreateDraft;
  return draft.v === 1 && typeof draft.name === 'string' && Array.isArray(draft.tags) && Array.isArray(draft.cards);
}

const filled = (card: CardEntry) => card.question.trim() !== '' && card.answer.trim() !== '';
const empty = (card: CardEntry) => card.question.trim() === '' && card.answer.trim() === '';

const ICON_BUTTON =
  'flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border-2 border-pg-border bg-pg-surface text-pg-text transition-colors hover:bg-pg-cream disabled:cursor-not-allowed disabled:opacity-40';

/**
 * Write a deck by hand. Local-first: saving works offline and the deck is
 * sent when a connection is available. Everything typed is kept in the draft
 * `deck-create` until the deck is saved or the form is discarded.
 */
export const FlashcardCreatePage: React.FC = () => {
  const navigate = useNavigate();
  const draft = useDraft<CreateDraft>('deck-create', INITIAL);
  const { setValue, clear } = draft;
  const form = isCreateDraft(draft.value) ? draft.value : INITIAL;
  const [saving, setSaving] = useState(false);
  const [showProblems, setShowProblems] = useState(false);

  const update = (change: (current: CreateDraft) => CreateDraft) => {
    setValue((previous) => change(isCreateDraft(previous) ? previous : INITIAL));
  };

  const updateCard = (key: string, field: 'question' | 'answer', value: string) => {
    update((current) => ({
      ...current,
      cards: current.cards.map((card) => (card.key === key ? { ...card, [field]: value } : card)),
    }));
  };

  const moveCard = (index: number, delta: -1 | 1) => {
    update((current) => {
      const target = index + delta;
      if (target < 0 || target >= current.cards.length) return current;
      const cards = current.cards.slice();
      [cards[index], cards[target]] = [cards[target], cards[index]];
      return { ...current, cards };
    });
  };

  const readyCards = form.cards.filter(filled);
  const halfFilled = form.cards.filter((card) => !filled(card) && !empty(card));
  const nameMissing = form.name.trim() === '';
  const canSave = !nameMissing && readyCards.length > 0 && halfFilled.length === 0;

  const handleSave = async () => {
    if (!canSave) {
      setShowProblems(true);
      return;
    }
    setSaving(true);
    try {
      await sync.decks.create({
        name: form.name.trim(),
        category: form.category || null,
        tags: form.tags,
        cards: readyCards.map((card) => ({ question: card.question.trim(), answer: card.answer.trim() })),
      });
      clear();
      toast.success('Flashcard deck created!');
      navigate('/flashcards');
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : "Couldn't save the deck");
    } finally {
      setSaving(false);
    }
  };

  const handleDiscard = () => {
    clear();
    navigate('/flashcards');
  };

  // The saved form must be read before anything can be typed over it.
  if (!draft.ready) {
    return <div data-testid="create-loading" aria-busy="true" className="min-h-[40vh]" />;
  }

  return (
    <div className="mx-auto w-full min-w-0 max-w-5xl px-0 py-2 sm:px-2 sm:py-4" data-testid="deck-create-page">
      {/* Header */}
      <div className="mb-4 flex min-w-0 items-center gap-3 rounded-2xl border-3 border-pg-navy bg-pg-surface p-4 shadow-clay-coral sm:mb-6 sm:p-6">
        <button type="button" aria-label="Back to decks" onClick={() => navigate('/flashcards')} className={ICON_BUTTON}>
          <ArrowLeft className="h-5 w-5" aria-hidden="true" />
        </button>
        <div className="min-w-0">
          <h1 className="font-heading text-2xl font-bold text-pg-navy">Create flashcards</h1>
          <p className="font-body text-sm text-pg-text-secondary">
            Add your own questions and answers. What you type is kept on this device until you save.
          </p>
        </div>
      </div>

      {/* Deck details */}
      <div className="mb-4 rounded-2xl border-3 border-pg-navy bg-pg-surface p-4 shadow-clay-teal sm:mb-6 sm:p-6">
        <div className="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <div className="min-w-0">
            <label htmlFor="deck-create-name" className="mb-2 block font-body text-sm font-medium text-pg-navy">
              Deck name *
            </label>
            <input
              id="deck-create-name"
              type="text"
              data-testid="deck-name-input"
              value={form.name}
              maxLength={200}
              onChange={(event) => update((current) => ({ ...current, name: event.target.value }))}
              placeholder="e.g., Biology Chapter 5"
              aria-invalid={showProblems && nameMissing}
              className={cn('input-auth w-full', showProblems && nameMissing && 'border-red-500')}
            />
            {showProblems && nameMissing && (
              <p role="alert" className="mt-1 font-body text-sm text-pg-coral">
                Give the deck a name.
              </p>
            )}
          </div>
          <div className="min-w-0">
            <label htmlFor="deck-create-category" className="mb-2 block font-body text-sm font-medium text-pg-navy">
              Category
            </label>
            <Select
              id="deck-create-category"
              data-testid="deck-category-select"
              value={form.category}
              onChange={(event) => update((current) => ({ ...current, category: event.target.value }))}
              options={DECK_CATEGORIES}
            />
          </div>
        </div>
        <TagsInput
          className="mt-4"
          testId="deck-tags-input"
          tags={form.tags}
          onChange={(tags) => update((current) => ({ ...current, tags }))}
        />
      </div>

      {/* Cards */}
      <ol className="mb-4 space-y-4">
        {form.cards.map((card, index) => {
          const incomplete = showProblems && !filled(card) && !empty(card);
          return (
            <li
              key={card.key}
              data-testid="create-row"
              className={cn(
                'rounded-2xl border-3 bg-pg-surface p-4 sm:p-5',
                incomplete ? 'border-red-500' : 'border-pg-navy',
              )}
            >
              <div className="mb-3 flex min-w-0 items-center justify-between gap-2">
                <span className="font-body text-sm font-semibold text-pg-text-secondary">Card {index + 1}</span>
                <div className="flex shrink-0 items-center gap-2">
                  <button type="button" aria-label={`Move card ${index + 1} up`} title="Move up" disabled={index === 0} onClick={() => moveCard(index, -1)} className={ICON_BUTTON}>
                    <ArrowUp className="h-4 w-4" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Move card ${index + 1} down`}
                    title="Move down"
                    disabled={index === form.cards.length - 1}
                    onClick={() => moveCard(index, 1)}
                    className={ICON_BUTTON}
                  >
                    <ArrowDown className="h-4 w-4" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    data-testid="create-row-remove"
                    aria-label={`Remove card ${index + 1}`}
                    title="Remove"
                    disabled={form.cards.length <= 1}
                    onClick={() => update((current) => ({ ...current, cards: current.cards.filter((entry) => entry.key !== card.key) }))}
                    className={ICON_BUTTON}
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
              </div>
              <div className="grid min-w-0 grid-cols-1 gap-3 md:grid-cols-2">
                <div className="min-w-0">
                  <label htmlFor={`create-q-${card.key}`} className="mb-1 block font-body text-xs text-pg-text-secondary">
                    Question / front
                  </label>
                  <textarea
                    id={`create-q-${card.key}`}
                    data-testid="card-question-input"
                    value={card.question}
                    onChange={(event) => updateCard(card.key, 'question', event.target.value)}
                    placeholder="Enter question…"
                    rows={3}
                    className="input-auth w-full resize-y text-sm"
                  />
                </div>
                <div className="min-w-0">
                  <label htmlFor={`create-a-${card.key}`} className="mb-1 block font-body text-xs text-pg-text-secondary">
                    Answer / back
                  </label>
                  <textarea
                    id={`create-a-${card.key}`}
                    data-testid="card-answer-input"
                    value={card.answer}
                    onChange={(event) => updateCard(card.key, 'answer', event.target.value)}
                    placeholder="Enter answer…"
                    rows={3}
                    className="input-auth w-full resize-y text-sm"
                  />
                </div>
              </div>
              {incomplete && (
                <p role="alert" className="mt-2 font-body text-sm text-pg-coral">
                  This card needs both a question and an answer (or remove it).
                </p>
              )}
            </li>
          );
        })}
      </ol>

      <button
        type="button"
        data-testid="create-add-card"
        onClick={() => update((current) => ({ ...current, cards: [...current.cards, newRow()] }))}
        className="mb-6 flex w-full items-center justify-center gap-2 rounded-2xl border-3 border-dashed border-pg-border bg-pg-surface p-4 font-body text-pg-text transition-colors hover:bg-pg-cream"
      >
        <Plus className="h-5 w-5" aria-hidden="true" />
        Add card
      </button>

      {/* Save */}
      <div className="flex min-w-0 flex-col gap-3 rounded-2xl border-3 border-pg-navy bg-pg-surface p-4 shadow-clay-yellow sm:flex-row sm:items-center sm:justify-between sm:p-6">
        <p className="font-body text-sm text-pg-text-secondary" data-testid="create-ready-count">
          {readyCards.length} {readyCards.length === 1 ? 'card' : 'cards'} ready
          {showProblems && readyCards.length === 0 && halfFilled.length === 0 && (
            <span role="alert" className="block text-pg-coral">
              Add at least one card with a question and an answer.
            </span>
          )}
        </p>
        <div className="flex flex-col gap-3 sm:flex-row">
          <button type="button" data-testid="create-deck-discard" onClick={handleDiscard} className="pg-btn pg-btn-outline justify-center">
            Discard
          </button>
          <button
            type="button"
            data-testid="create-deck-save"
            onClick={() => void handleSave()}
            disabled={saving}
            aria-disabled={saving || !canSave}
            className={cn('pg-btn pg-btn-coral justify-center disabled:cursor-wait disabled:opacity-60', !canSave && 'opacity-60')}
          >
            {saving ? 'Saving…' : 'Create deck'}
          </button>
        </div>
      </div>
    </div>
  );
};
