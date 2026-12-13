import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import ReactDOM from 'react-dom';
import {
  AlertCircle,
  Clock,
  CloudOff,
  Edit3,
  FileDown,
  Hash,
  Loader2,
  MoreVertical,
  Pencil,
  Play,
  Share2,
  Tag,
  Trash2,
  Trophy,
} from 'lucide-react';
import type { Quiz } from '@/types/quiz.types';
import { DIFFICULTY_CONFIG, formatBestScore, getCategoryInfo } from '@/types/quiz.types';
import { cn } from '@/lib/utils';
import { safeFormatDistanceToNow } from '@/utils/dateUtils';
import { pdfService } from '@/services/pdf.service';
import toast from 'react-hot-toast';
import { ShareModal } from '@/components/common/ShareModal';

interface QuizCardProps {
  quiz: Quiz;
  onStart: (quiz: Quiz) => void;
  onEdit: (quiz: Quiz) => void;
  onDelete: (quiz: Quiz) => void;
  onRename: (quiz: Quiz) => void;
  onUpdateTags: (quiz: Quiz) => void;
  viewMode?: 'grid' | 'list';
  /** Sharing and PDF export need a connection. */
  online?: boolean;
  /** Position in the list; only picks the accent colour. */
  index?: number;
}

const SHADOWS = ['shadow-clay-coral', 'shadow-clay-teal', 'shadow-clay-yellow', 'shadow-clay-lilac'];
const MENU_WIDTH = 200;
const VISIBLE_TAGS = 3;

const DIFFICULTY_BADGE: Record<NonNullable<Quiz['difficulty']>, string> = {
  easy: 'bg-pg-teal/20 border-pg-teal',
  medium: 'bg-pg-yellow/20 border-pg-yellow',
  hard: 'bg-pg-coral/20 border-pg-coral',
};

const chip = 'inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border-2 px-2.5 py-0.5 text-xs font-body font-semibold text-pg-text';
const menuItem =
  'flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm font-body text-pg-navy transition-colors hover:bg-pg-cream disabled:cursor-not-allowed disabled:opacity-50';

export const QuizCard: React.FC<QuizCardProps> = ({
  quiz,
  onStart,
  onEdit,
  onDelete,
  onRename,
  onUpdateTags,
  viewMode = 'grid',
  online = true,
  index = 0,
}) => {
  const [showMenu, setShowMenu] = useState(false);
  const [showShareModal, setShowShareModal] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [isExportingPDF, setIsExportingPDF] = useState(false);
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const category = getCategoryInfo(quiz.category);
  const difficulty = quiz.difficulty ? DIFFICULTY_CONFIG[quiz.difficulty] : null;
  const bestScore = formatBestScore(quiz);
  const questionCount = quiz.questions.length;
  const tags = quiz.tags ?? [];
  const shownTags = tags.slice(0, VISIBLE_TAGS);
  const hiddenTags = tags.slice(VISIBLE_TAGS);
  const isList = viewMode === 'list';

  /** Puts the menu next to its button, wherever the button is on screen right now. */
  const placeMenu = useCallback(() => {
    const button = menuBtnRef.current;
    if (!button) return;
    const rect = button.getBoundingClientRect();
    // The button has been scrolled off the screen: nothing left to hang the menu on.
    if (rect.bottom < 0 || rect.top > window.innerHeight) {
      setShowMenu(false);
      return;
    }
    const height = menuRef.current?.offsetHeight ?? 0;
    // Right-aligned under the button, but never off either edge of a narrow screen.
    const maxLeft = Math.max(8, window.innerWidth - MENU_WIDTH - 8);
    // Below the button when there is room, otherwise above it.
    const below = rect.bottom + 4;
    const top = below + height <= window.innerHeight - 8 ? below : Math.max(8, rect.top - 4 - height);
    const left = Math.min(Math.max(8, rect.right - MENU_WIDTH), maxLeft);
    setMenuPos((current) => (current && current.top === top && current.left === left ? current : { top, left }));
  }, []);

  // The menu is rendered invisibly first, measured here, then placed.
  useLayoutEffect(() => {
    if (!showMenu) {
      setMenuPos(null);
      return;
    }
    placeMenu();
  }, [showMenu, placeMenu]);

  useEffect(() => {
    if (!showMenu) return;
    const close = () => setShowMenu(false);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    // A fixed-position menu would drift away from its button on scroll or
    // resize: it follows the button instead. (Closing here would also close a
    // menu opened while the page is still gliding to a stop.)
    window.addEventListener('resize', placeMenu);
    window.addEventListener('scroll', placeMenu, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('resize', placeMenu);
      window.removeEventListener('scroll', placeMenu, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [showMenu, placeMenu]);

  const handleExportPDF = async () => {
    setShowMenu(false);
    setIsExportingPDF(true);
    try {
      const blob = await pdfService.generatePDF({
        content: JSON.stringify({
          title: quiz.title,
          description: quiz.description,
          questions: quiz.questions.map((q) => ({
            question: q.question,
            options: q.options,
            correctAnswer: q.options[q.correctAnswer],
            explanation: q.explanation,
          })),
        }),
        type: 'quiz',
        title: quiz.title,
      });
      pdfService.downloadPDF(blob, `quiz-${quiz.title.toLowerCase().replace(/\s+/g, '-')}.pdf`);
      toast.success('PDF downloaded');
    } catch {
      toast.error('Failed to export PDF');
    } finally {
      setIsExportingPDF(false);
    }
  };

  const needsConnection = !online ? 'Needs a connection' : undefined;
  // The server has to know the quiz before it can make a share link for it.
  const shareBlocked = !online || quiz.pending;
  const shareHint = !online ? 'Needs a connection' : quiz.pending ? 'Available once this quiz has been saved to your account' : undefined;

  const dropdownMenu =
    showMenu
      ? ReactDOM.createPortal(
          <>
            <div className="fixed inset-0 z-[9998]" data-testid="card-menu-backdrop" onClick={() => setShowMenu(false)} />
            <div
              ref={menuRef}
              role="menu"
              data-testid="card-menu-list"
              className="fixed z-[9999] overflow-hidden rounded-xl border-2 border-pg-navy bg-pg-surface shadow-clay-navy"
              style={menuPos ? { top: menuPos.top, left: menuPos.left, width: MENU_WIDTH } : { top: 0, left: 0, width: MENU_WIDTH, visibility: 'hidden' }}
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setShowMenu(false);
                  onRename(quiz);
                }}
                className={menuItem}
              >
                <Edit3 aria-hidden="true" className="h-4 w-4 shrink-0" />
                Rename
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setShowMenu(false);
                  onUpdateTags(quiz);
                }}
                className={menuItem}
              >
                <Tag aria-hidden="true" className="h-4 w-4 shrink-0" />
                Edit Tags
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={shareBlocked}
                title={shareHint}
                onClick={() => {
                  setShowMenu(false);
                  setShowShareModal(true);
                }}
                className={menuItem}
              >
                <Share2 aria-hidden="true" className="h-4 w-4 shrink-0" />
                Share
              </button>
              <button type="button" role="menuitem" onClick={handleExportPDF} disabled={isExportingPDF || !online} title={needsConnection} className={menuItem}>
                {isExportingPDF ? <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin" /> : <FileDown aria-hidden="true" className="h-4 w-4 shrink-0" />}
                {isExportingPDF ? 'Exporting...' : 'Export PDF'}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setShowMenu(false);
                  onDelete(quiz);
                }}
                className={cn(menuItem, 'text-pg-coral')}
              >
                <Trash2 aria-hidden="true" className="h-4 w-4 shrink-0" />
                Delete
              </button>
            </div>
          </>,
          document.getElementById('modal-root') ?? document.body,
        )
      : null;

  return (
    <article
      data-testid="quiz-card"
      data-quiz-id={quiz.id}
      data-view={viewMode}
      className={cn(
        'flex min-w-0 flex-col gap-3 rounded-2xl border-3 border-pg-navy bg-pg-surface',
        isList ? 'p-4' : 'h-full p-4 sm:p-5',
        SHADOWS[index % SHADOWS.length],
      )}
    >
      {/* Title row. The menu button is always there: touch screens have no hover. */}
      <div className="flex min-w-0 items-start gap-3">
        <div
          aria-hidden="true"
          className={cn(
            'flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-xl border-2 border-pg-navy text-lg leading-none',
            category?.gradient ?? 'bg-pg-indigo/20',
          )}
        >
          {category?.icon ?? '🎯'}
        </div>
        <div className="min-w-0 flex-1">
          <h3
            data-testid="card-title"
            title={quiz.title}
            className={cn('font-heading text-lg leading-snug text-pg-navy [overflow-wrap:anywhere]', isList ? 'line-clamp-1' : 'line-clamp-2')}
          >
            {quiz.title || 'Untitled quiz'}
          </h3>
          {quiz.description && (
            <p title={quiz.description} className="line-clamp-1 text-sm font-body text-pg-text-secondary [overflow-wrap:anywhere]">
              {quiz.description}
            </p>
          )}
        </div>
        <button
          ref={menuBtnRef}
          type="button"
          data-testid="card-menu"
          aria-label={`More actions for ${quiz.title || 'this quiz'}`}
          aria-haspopup="menu"
          aria-expanded={showMenu}
          onClick={() => setShowMenu((open) => !open)}
          className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border-2 border-[color:var(--pg-border)] text-pg-navy transition-colors hover:bg-pg-cream"
        >
          <MoreVertical aria-hidden="true" className="h-4 w-4" />
        </button>
        {dropdownMenu}
      </div>

      {/* Facts */}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className={cn(chip, 'border-pg-navy bg-pg-yellow/20')} title={`${questionCount} question${questionCount === 1 ? '' : 's'}`}>
          <Hash aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
          <span data-testid="card-question-count">{questionCount}</span>
          <span className="sr-only">question{questionCount === 1 ? '' : 's'}</span>
        </span>
        {bestScore && (
          <span data-testid="card-best-score" className={cn(chip, 'border-pg-navy bg-pg-yellow/20')} title={`Best score ${bestScore}`}>
            <Trophy aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            <span className="sr-only">Best score </span>
            {bestScore}
          </span>
        )}
        {difficulty && quiz.difficulty && (
          <span data-testid="card-difficulty" className={cn(chip, DIFFICULTY_BADGE[quiz.difficulty])}>
            {difficulty.label}
          </span>
        )}
        {category && (
          <span data-testid="card-category" className={cn(chip, 'border-[color:var(--pg-border)]')} title={category.name}>
            <span className="min-w-0 truncate">{category.name}</span>
          </span>
        )}
        {quiz.stats?.lastAttempt && (
          <span className="inline-flex min-w-0 items-center gap-1 text-xs font-body text-pg-text-secondary">
            <Clock aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 truncate">{safeFormatDistanceToNow(quiz.stats.lastAttempt, { addSuffix: true })}</span>
          </span>
        )}
        {quiz.conflictId && (
          <span data-testid="card-conflict" className={cn(chip, 'border-pg-coral bg-pg-coral/10')} title="Edited differently on another device. Review it from the banner at the top.">
            <AlertCircle aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            To review
          </span>
        )}
        {quiz.pending && (
          <span data-testid="card-pending" className="inline-flex min-w-0 items-center gap-1 text-xs font-body text-pg-text-secondary" title="This quiz has changes that have not reached your account yet. They will be sent automatically.">
            <CloudOff aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            Saved on this device
          </span>
        )}
      </div>

      {/* Tags: a few, then "+N" */}
      {tags.length > 0 && (
        <div data-testid="card-tags" className="flex min-w-0 flex-wrap items-center gap-1.5">
          {shownTags.map((tag) => (
            <span key={tag} title={tag} className="min-w-0 max-w-full truncate rounded-full border border-pg-navy bg-pg-cream px-2.5 py-0.5 text-xs font-body text-pg-navy">
              {tag}
            </span>
          ))}
          {hiddenTags.length > 0 && (
            <span data-testid="card-tags-more" title={hiddenTags.join(', ')} className="shrink-0 rounded-full border border-[color:var(--pg-border)] px-2 py-0.5 text-xs font-body font-semibold text-pg-text-secondary">
              +{hiddenTags.length}
              <span className="sr-only"> more tags: {hiddenTags.join(', ')}</span>
            </span>
          )}
        </div>
      )}

      {/* Actions: two stacked full-width rows in every view and at every width. */}
      <div className="mt-auto flex min-w-0 flex-col gap-2">
        <button
          type="button"
          data-testid="card-start"
          onClick={() => onStart(quiz)}
          className="btn-gradient flex w-full min-w-0 items-center justify-center gap-2 rounded-xl px-4 py-2.5 font-heading text-white"
        >
          <Play aria-hidden="true" className="h-4 w-4 shrink-0" />
          Start
        </button>
        <button
          type="button"
          data-testid="card-edit"
          onClick={() => onEdit(quiz)}
          className="flex w-full min-w-0 items-center justify-center gap-2 rounded-xl border-2 border-pg-navy bg-pg-surface px-4 py-2.5 font-heading text-pg-navy transition-colors hover:bg-pg-cream"
        >
          <Pencil aria-hidden="true" className="h-4 w-4 shrink-0" />
          Edit
        </button>
      </div>

      <ShareModal isOpen={showShareModal} onClose={() => setShowShareModal(false)} contentType="quiz" contentId={quiz.id} title={quiz.title} />
    </article>
  );
};
