import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { newId } from '@/components/quiz/newId';
import { useNavigate, useParams } from 'react-router-dom';
import { CheckCircle2, Clock, Home, Pencil, RotateCw, Trophy, X } from 'lucide-react';
import { format, formatDistanceToNow } from 'date-fns';
import toast from 'react-hot-toast';
import {
  clearResumeItem,
  setResumeItem,
  sync,
  useDeck,
  useDeckCards,
  useDraft,
  type ReviewQuality,
} from '@/sync';
import { ConflictBanner } from '@/components/sync/ConflictBanner';
import { FlipCard } from '@/components/flashcards/study/FlipCard';
import {
  IDLE_STUDY,
  adoptRecordedReviews,
  countStudiable,
  dueCards,
  flipStudy,
  isStudyDraft,
  nextDueAfter,
  rateStudy,
  skipMissingCards,
  startStudy,
  studyDraftKey,
  summarizeStudy,
  type StudyDraft,
  type StudySummary,
} from '@/components/flashcards/study/studySession';
import { RATING_QUALITY, type StudyRating } from '@/utils/spacedRepetition';
import { cn } from '@/lib/utils';

const RATINGS: Array<{ rating: StudyRating; label: string; hint: string; className: string }> = [
  { rating: 'again', label: 'Again', hint: 'I did not know it', className: 'bg-pg-coral/20' },
  { rating: 'hard', label: 'Hard', hint: 'I barely knew it', className: 'bg-pg-yellow/30' },
  { rating: 'good', label: 'Good', hint: 'I knew it', className: 'bg-pg-teal/20' },
  { rating: 'easy', label: 'Easy', hint: 'I knew it at once', className: 'bg-pg-lilac/25' },
];

/**
 * The completion record of each finished session, by session id. Module-level
 * on purpose: React StrictMode runs effects twice and a route can remount,
 * and neither may record (and award XP for) the same session a second time.
 * Resolves true once the session is recorded.
 */
const completions = new Map<string, Promise<boolean>>();

function newSessionId(): string {
  return newId();
}

function formatDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

interface Finished {
  summary: StudySummary;
  practice: boolean;
}

const Shell: React.FC<{ children: React.ReactNode; testId?: string }> = ({ children, testId }) => (
  <div className="mx-auto w-full min-w-0 max-w-3xl px-0 py-2 sm:px-2 sm:py-6" data-testid={testId}>
    {children}
  </div>
);

export const FlashcardStudyPage: React.FC = () => {
  const { id } = useParams<{ id: string }>();
  const deckId = id ?? '';
  const navigate = useNavigate();
  const deck = useDeck(id);
  const cards = useDeckCards(id);
  const draft = useDraft<StudyDraft>(studyDraftKey(deckId), IDLE_STUDY);
  const { setValue, clear } = draft;

  const [finished, setFinished] = useState<Finished | null>(null);
  const [recording, setRecording] = useState(false);
  const recordingRef = useRef(false);

  // Nothing is decided (and nothing is shown) before the saved session, the
  // deck and its cards have all been read: a restored session must not be
  // replaced by a fresh one, and "no cards" must not flash while loading.
  const loaded = draft.ready && !deck.loading && !cards.loading;
  const session = isStudyDraft(draft.value) ? draft.value : IDLE_STUDY;
  const cardById = useMemo(() => new Map(cards.data.map((card) => [card.id, card])), [cards.data]);

  // "Start" studies what is due, at once.
  useEffect(() => {
    if (!loaded || finished || session.phase !== 'idle') return;
    const now = Date.now();
    if (dueCards(cards.data, now).length === 0) return;
    setValue((previous) => {
      const current = isStudyDraft(previous) ? previous : IDLE_STUDY;
      return current.phase === 'idle' ? startStudy(cards.data, { practice: false, now, sessionId: newSessionId() }) : current;
    });
  }, [loaded, finished, session.phase, cards.data, setValue]);

  // Cards deleted since the session began are stepped over.
  useEffect(() => {
    if (!loaded || session.phase !== 'studying') return;
    if (cardById.has(session.queue[session.index])) return;
    setValue((previous) =>
      isStudyDraft(previous) ? skipMissingCards(previous, (cardId) => cardById.has(cardId), Date.now()) : previous,
    );
  }, [loaded, session.phase, session.queue, session.index, cardById, setValue]);

  // A review that was saved just before the tab went away is not asked again.
  useEffect(() => {
    if (!loaded || session.phase !== 'studying' || session.practice || recording) return;
    const adopted = adoptRecordedReviews(session, (cardId) => cardById.get(cardId), Date.now());
    if (adopted === session) return;
    setValue((previous) =>
      isStudyDraft(previous) && !recordingRef.current
        ? adoptRecordedReviews(previous, (cardId) => cardById.get(cardId), Date.now())
        : previous,
    );
  }, [loaded, session, cardById, recording, setValue]);

  // "Continue where you left off" on the dashboard.
  const deckName = deck.data?.name ?? '';
  useEffect(() => {
    if (!loaded || !deckId || session.phase !== 'studying') return;
    setResumeItem({
      kind: 'flashcards',
      id: deckId,
      title: deckName || 'Flashcards',
      detail: `Card ${Math.min(session.index + 1, session.queue.length)} of ${session.queue.length}`,
      href: `/flashcards/${deckId}/study`,
      updatedAt: Date.now(),
    });
  }, [loaded, deckId, deckName, session.phase, session.index, session.queue.length]);

  // Completion: recorded exactly once, then the draft is gone.
  const recordCompletion = useCallback(
    async (completed: StudyDraft): Promise<boolean> => {
      let recorded = completions.get(completed.sessionId);
      if (!recorded) {
        recorded = (async () => {
          try {
            if (completed.ratings.length > 0) {
              const endTime = completed.endTime ?? new Date().toISOString();
              await sync.sessions.completeFlashcards({
                id: completed.sessionId,
                deckId,
                cardIds: completed.ratings.map((rating) => rating.cardId),
                correctAnswers: summarizeStudy(completed).correct,
                startTime: completed.startTime ?? endTime,
                endTime,
              });
            }
            return true;
          } catch (error) {
            // Not recorded: the finished session stays in the draft, and is
            // recorded by "Keep studying" or the next visit to this page.
            completions.delete(completed.sessionId);
            toast.error(error instanceof Error && error.message ? error.message : "Couldn't save this session");
            return false;
          }
        })();
        completions.set(completed.sessionId, recorded);
      }
      const done = await recorded;
      // Also when it was recorded by an earlier mount: the draft must not outlive the record.
      if (done) clear();
      return done;
    },
    [deckId, clear],
  );

  useEffect(() => {
    if (!loaded || !deckId || session.phase !== 'complete') return;
    setFinished((current) => current ?? { summary: summarizeStudy(session), practice: session.practice });
    clearResumeItem('flashcards', deckId);
    void recordCompletion(session);
  }, [loaded, deckId, session, recordCompletion]);

  const keepStudying = async () => {
    // A session whose record failed is still in the draft: record it before moving on.
    if (session.phase === 'complete' && !(await recordCompletion(session))) return;
    setFinished(null);
  };

  const flip = useCallback(() => {
    setValue((previous) => (isStudyDraft(previous) ? flipStudy(previous) : previous));
  }, [setValue]);

  const rate = useCallback(
    async (quality: ReviewQuality) => {
      if (recordingRef.current || session.phase !== 'studying' || session.side !== 'back') return;
      const cardId = session.queue[session.index];
      recordingRef.current = true;
      setRecording(true);
      try {
        // Durable first, then move on: a rating is never shown as given
        // unless it is saved. Practice never touches the schedule.
        if (!session.practice) await sync.cards.review(cardId, quality);
        setValue((previous) => (isStudyDraft(previous) ? rateStudy(previous, cardId, quality, Date.now()) : previous));
      } catch (error) {
        toast.error(error instanceof Error && error.message ? error.message : "Couldn't save your rating");
      } finally {
        recordingRef.current = false;
        setRecording(false);
      }
    },
    [session.phase, session.side, session.queue, session.index, session.practice, setValue],
  );

  // Space/Enter turn the card, 1–4 rate it.
  useEffect(() => {
    if (!loaded || session.phase !== 'studying') return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (target && target.closest('button, a, input, textarea, select, [role="button"], [role="dialog"]')) return;
      if (event.key === ' ' || event.key === 'Enter') {
        event.preventDefault();
        flip();
      } else if (session.side === 'back' && ['1', '2', '3', '4'].includes(event.key)) {
        event.preventDefault();
        void rate(RATING_QUALITY[RATINGS[Number(event.key) - 1].rating]);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [loaded, session.phase, session.side, flip, rate]);

  const startPractice = () => {
    setFinished(null);
    setValue(startStudy(cards.data, { practice: true, now: Date.now(), sessionId: newSessionId() }));
  };

  const backToDecks = () => navigate('/flashcards');

  if (!loaded) {
    return <div data-testid="study-loading" aria-busy="true" className="min-h-[40vh]" />;
  }

  // ───────────────────────────── results ─────────────────────────────
  if (finished) {
    const { summary, practice } = finished;
    return (
      <Shell testId="study-complete">
        <div className="rounded-2xl border-3 border-pg-navy bg-pg-surface p-5 text-center shadow-clay-yellow sm:p-8">
          <Trophy className="mx-auto mb-3 h-12 w-12 text-pg-yellow" aria-hidden="true" />
          <h1 className="mb-1 font-heading text-2xl font-bold text-pg-navy sm:text-3xl">
            {practice ? 'Practice complete!' : 'Study session complete!'}
          </h1>
          <p className="mb-6 break-words font-body text-pg-text-secondary [overflow-wrap:anywhere]">{deckName}</p>

          <dl className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-4">
            {(
              [
                ['Cards reviewed', summary.reviewed, 'study-result-reviewed'],
                ['Easy', summary.counts.easy, 'study-result-easy'],
                ['Good', summary.counts.good, 'study-result-good'],
                ['Need practice', summary.counts.hard + summary.counts.again, 'study-result-practice'],
              ] as const
            ).map(([label, value, testId]) => (
              <div key={label} className="rounded-xl border-2 border-pg-border bg-pg-cream p-3">
                <dd data-testid={testId} className="font-heading text-2xl font-bold text-pg-navy">
                  {value}
                </dd>
                <dt className="font-body text-sm text-pg-text-secondary">{label}</dt>
              </div>
            ))}
          </dl>

          <p className="mb-6 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 font-body text-pg-text-secondary">
            <Clock className="h-5 w-5" aria-hidden="true" />
            <span>Time: {formatDuration(summary.seconds)}</span>
            {practice && <span>· Practice does not change when cards are due</span>}
          </p>

          <div className="flex flex-col justify-center gap-3 sm:flex-row">
            <button type="button" data-testid="study-back" onClick={backToDecks} className="pg-btn pg-btn-outline justify-center">
              <Home className="h-5 w-5" aria-hidden="true" />
              Back to decks
            </button>
            <button
              type="button"
              data-testid="study-again"
              onClick={() => void keepStudying()}
              className="pg-btn pg-btn-coral justify-center"
            >
              <RotateCw className="h-5 w-5" aria-hidden="true" />
              Keep studying
            </button>
          </div>
        </div>
      </Shell>
    );
  }

  // ───────────────────────────── entry screens ─────────────────────────────
  if (session.phase !== 'studying') {
    const now = Date.now();
    const total = countStudiable(cards.data);
    const due = deck.data ? dueCards(cards.data, now).length : 0;

    // Due cards (or a finished session being recorded): the effects above take over within this frame.
    if (deck.data && (due > 0 || session.phase === 'complete')) {
      return <div data-testid="study-loading" aria-busy="true" className="min-h-[40vh]" />;
    }

    const nextDue = nextDueAfter(cards.data, now);
    return (
      <Shell testId="study-entry">
        {deck.data && <ConflictBanner scope={{ deckId }} />}
        <div className="rounded-2xl border-3 border-pg-navy bg-pg-surface p-5 text-center shadow-clay-teal sm:p-8">
          {!deck.data ? (
            <div data-testid="study-missing">
              <h1 className="mb-2 font-heading text-2xl text-pg-navy">This deck isn&rsquo;t here</h1>
              <p className="mb-6 font-body text-pg-text-secondary">It may have been deleted, or it has not reached this device yet.</p>
            </div>
          ) : total === 0 ? (
            <div data-testid="study-empty">
              <h1 className="mb-2 break-words font-heading text-2xl text-pg-navy [overflow-wrap:anywhere]">{deckName}</h1>
              <p className="mb-6 font-body text-pg-text-secondary">This deck has no cards yet.</p>
              <button
                type="button"
                data-testid="study-add-cards"
                onClick={() => navigate(`/flashcards/${deckId}/edit`)}
                className="pg-btn pg-btn-coral mb-3 w-full justify-center sm:w-auto"
              >
                <Pencil className="h-5 w-5" aria-hidden="true" />
                Add cards
              </button>
            </div>
          ) : (
            <div data-testid="study-caught-up">
              <CheckCircle2 className="mx-auto mb-3 h-12 w-12 text-pg-teal" aria-hidden="true" />
              <h1 className="mb-1 font-heading text-2xl font-bold text-pg-navy sm:text-3xl">All caught up</h1>
              <p className="mb-2 break-words font-body text-pg-text-secondary [overflow-wrap:anywhere]">{deckName}</p>
              <p className="mb-6 font-body text-pg-text" data-testid="study-next-due">
                {nextDue !== null
                  ? `Nothing is due right now. The next card is due ${formatDistanceToNow(nextDue, { addSuffix: true })} (${format(nextDue, 'EEE d MMM, HH:mm')}).`
                  : 'Nothing is due right now.'}
              </p>
              <button
                type="button"
                data-testid="practice-anyway"
                onClick={startPractice}
                className="pg-btn pg-btn-coral mb-2 w-full justify-center sm:w-auto"
              >
                <RotateCw className="h-5 w-5" aria-hidden="true" />
                Practice anyway
              </button>
              <p className="mb-4 font-body text-sm text-pg-text-secondary">
                Practice goes through all {total} {total === 1 ? 'card' : 'cards'} and does not change when they are due.
              </p>
            </div>
          )}
          <div>
            <button type="button" data-testid="study-back" onClick={backToDecks} className="pg-btn pg-btn-outline w-full justify-center sm:w-auto">
              <Home className="h-5 w-5" aria-hidden="true" />
              Back to decks
            </button>
          </div>
        </div>
      </Shell>
    );
  }

  // ───────────────────────────── studying ─────────────────────────────
  const currentCard = cardById.get(session.queue[session.index]);
  if (!currentCard) {
    // Being stepped over by the effect above.
    return <div data-testid="study-loading" aria-busy="true" className="min-h-[40vh]" />;
  }

  const position = session.index + 1;
  const total = session.queue.length;
  const showingBack = session.side === 'back';

  return (
    <Shell testId="study-session">
      <div className="mb-4 flex min-w-0 items-center gap-3 sm:mb-6">
        <button
          type="button"
          data-testid="study-close"
          aria-label="Leave (your place is kept)"
          title="Leave (your place is kept)"
          onClick={backToDecks}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border-2 border-pg-border bg-pg-surface text-pg-text transition-colors hover:bg-pg-cream"
        >
          <X className="h-5 w-5" aria-hidden="true" />
        </button>

        <div className="min-w-0 flex-1">
          <div className="mb-2 flex min-w-0 items-center justify-between gap-3 font-body text-sm text-pg-text-secondary">
            <span className="truncate" title={deckName}>
              {deckName}
            </span>
            <span
              data-testid="study-progress"
              data-current={position}
              data-total={total}
              className="shrink-0 font-semibold text-pg-text"
              aria-label={`Card ${position} of ${total}`}
            >
              {position} / {total}
            </span>
          </div>
          <div className="pg-xp-track h-2" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={session.index}>
            <div className="pg-xp-fill transition-all duration-300" style={{ width: `${(session.index / total) * 100}%` }} />
          </div>
        </div>
      </div>

      {session.practice && (
        <p data-testid="study-practice-note" className="mb-4 rounded-xl border-2 border-dashed border-pg-border bg-pg-cream px-3 py-2 text-center font-body text-sm text-pg-text">
          Practice — ratings here do not change when cards are due.
        </p>
      )}

      <ConflictBanner scope={{ deckId }} />

      <div className="mb-6">
        <FlipCard
          key={currentCard.id}
          cardId={currentCard.id}
          question={currentCard.question}
          answer={currentCard.answer}
          citation={currentCard.citation}
          side={session.side}
          onFlip={flip}
          toReview={!!currentCard.conflictId}
        />
      </div>

      <div className="space-y-3">
        {showingBack ? (
          <>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-4" role="group" aria-label="How well did you know it?">
              {RATINGS.map(({ rating, label, hint, className }) => (
                <button
                  key={rating}
                  type="button"
                  data-testid={`study-rate-${RATING_QUALITY[rating]}`}
                  data-rating={rating}
                  title={hint}
                  disabled={recording}
                  onClick={() => void rate(RATING_QUALITY[rating])}
                  className={cn(
                    'rounded-xl border-2 border-pg-navy px-4 py-3 font-heading font-semibold text-pg-text transition-transform hover:-translate-y-0.5 disabled:cursor-wait disabled:opacity-60',
                    className,
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            <button type="button" data-testid="study-flip" onClick={flip} className="pg-btn pg-btn-outline w-full justify-center">
              <RotateCw className="h-5 w-5" aria-hidden="true" />
              Show question
            </button>
          </>
        ) : (
          <button type="button" data-testid="study-flip" onClick={flip} className="pg-btn pg-btn-coral pg-btn-lg w-full justify-center">
            Reveal answer
          </button>
        )}
      </div>
    </Shell>
  );
};
