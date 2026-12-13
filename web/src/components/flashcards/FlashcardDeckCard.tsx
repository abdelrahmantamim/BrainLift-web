import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import ReactDOM from 'react-dom';
import {
  CheckCircle2,
  Clock,
  Eye,
  FileDown,
  GitCompareArrows,
  HardDrive,
  Layers,
  Loader2,
  MoreVertical,
  Pencil,
  Play,
  Share2,
  TextCursorInput,
  Trash2,
} from 'lucide-react';
import type { Deck } from '@/sync';
import { cn } from '@/lib/utils';
import { categoryLabel } from './deckCategories';
import { TagList } from './TagList';

export interface FlashcardDeckCardProps {
  deck: Deck;
  viewMode?: 'grid' | 'list';
  /** Sharing and PDF export need the server. */
  online?: boolean;
  /** True while this deck's PDF is being generated. */
  exporting?: boolean;
  onStart: (deck: Deck) => void;
  onEdit: (deck: Deck) => void;
  onBrowse: (deck: Deck) => void;
  onRename: (deck: Deck) => void;
  onShare: (deck: Deck) => void;
  onExport: (deck: Deck) => void;
  onDelete: (deck: Deck) => void;
}

// Rotating shadow colors for visual variety, stable per deck.
const shadowColors = ['shadow-clay-coral', 'shadow-clay-teal', 'shadow-clay-yellow', 'shadow-clay-lilac'];

function shadowFor(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return shadowColors[hash % shadowColors.length];
}

interface MenuItemProps {
  testId: string;
  icon: React.ReactNode;
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  hint?: string;
  danger?: boolean;
}

function MenuItem({ testId, icon, label, onSelect, disabled, hint, danger }: MenuItemProps) {
  return (
    <button
      type="button"
      role="menuitem"
      data-testid={testId}
      disabled={disabled}
      title={hint}
      onClick={onSelect}
      className={cn(
        'flex min-h-[44px] w-full items-center gap-2 px-4 py-2 text-left font-body text-sm transition-colors',
        'hover:bg-pg-cream focus-visible:bg-pg-cream focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50',
        danger ? 'text-pg-coral' : 'text-pg-text',
      )}
    >
      <span className="flex h-4 w-4 shrink-0 items-center justify-center">{icon}</span>
      <span className="min-w-0 flex-1">
        {label}
        {hint && <span className="block text-xs text-pg-text-secondary">{hint}</span>}
      </span>
    </button>
  );
}

/**
 * One deck in the list. The same layout serves the grid and the list view
 * (the list view is only more compact): title, what it is about, how much is
 * due, then Start and Edit as two full-width rows. Everything is reachable
 * by touch — nothing appears only on hover.
 */
export const FlashcardDeckCard: React.FC<FlashcardDeckCardProps> = ({
  deck,
  viewMode = 'grid',
  online = true,
  exporting = false,
  onStart,
  onEdit,
  onBrowse,
  onRename,
  onShare,
  onExport,
  onDelete,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuListRef = useRef<HTMLDivElement>(null);

  /** Puts the menu next to its button, wherever the button is on screen right now. */
  const placeMenu = useCallback(() => {
    const button = menuRef.current;
    const list = menuListRef.current;
    if (!button || !list) return;
    const rect = button.getBoundingClientRect();
    // The button has been scrolled off the screen: nothing left to hang the menu on.
    if (rect.bottom < 0 || rect.top > window.innerHeight) {
      setMenuOpen(false);
      return;
    }
    const width = list.offsetWidth;
    const height = list.offsetHeight;
    // Right-aligned under the button, but never off either edge of a narrow screen.
    const maxLeft = Math.max(8, window.innerWidth - width - 8);
    // Below the button when there is room, otherwise above it.
    const below = rect.bottom + 4;
    const top = below + height <= window.innerHeight - 8 ? below : Math.max(8, rect.top - 4 - height);
    const left = Math.min(Math.max(8, rect.right - width), maxLeft);
    setMenuPos((current) => (current && current.top === top && current.left === left ? current : { top, left }));
  }, []);

  // The menu is drawn over the page, not inside the card: it stays whole and
  // on top of the header and the bottom bar wherever the card is on screen.
  // It is rendered invisibly first, measured here, then placed.
  useLayoutEffect(() => {
    if (!menuOpen) {
      setMenuPos(null);
      return;
    }
    placeMenu();
  }, [menuOpen, placeMenu]);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const close = () => setMenuOpen(false);
    const onPointerDown = (event: Event) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || menuListRef.current?.contains(target)) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    // A fixed-position menu would drift away from its button on scroll or
    // resize: it follows the button instead. (Closing here would also close a
    // menu opened while the page is still gliding to a stop.)
    window.addEventListener('resize', placeMenu);
    window.addEventListener('scroll', placeMenu, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', placeMenu);
      window.removeEventListener('scroll', placeMenu, true);
    };
  }, [menuOpen, placeMenu]);

  const choose = (action: (deck: Deck) => void) => () => {
    setMenuOpen(false);
    action(deck);
  };

  const name = deck.name?.trim() ? deck.name : 'Untitled deck';
  const cardCount = deck.cardCount ?? 0;
  const dueCount = deck.dueCount ?? 0;
  const compact = viewMode === 'list';
  const category = deck.category && deck.category !== 'general' ? categoryLabel(deck.category) : '';
  const offlineHint = online ? undefined : 'Needs a connection';

  return (
    <article
      data-testid="deck-card"
      data-deck-id={deck.id}
      data-view={viewMode}
      aria-label={name}
      className={cn(
        'relative flex min-w-0 flex-col rounded-2xl border-3 border-pg-navy bg-pg-surface',
        shadowFor(deck.id),
        compact ? 'gap-2 p-3 sm:p-4' : 'gap-3 p-4 sm:p-5',
      )}
    >
      <header className="flex min-w-0 items-start gap-2">
        <div className="min-w-0 flex-1">
          <h3
            data-testid="deck-name"
            title={name}
            className="line-clamp-2 break-words font-heading text-lg leading-snug text-pg-navy [overflow-wrap:anywhere]"
          >
            {name}
          </h3>
          {deck.fileName && (
            <p className="truncate font-body text-sm text-pg-text-secondary" title={`From ${deck.fileName}`}>
              From {deck.fileName}
            </p>
          )}
        </div>

        <div ref={menuRef} className="relative shrink-0">
          <button
            type="button"
            data-testid="deck-menu"
            aria-label={`More actions for ${name}`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((open) => !open)}
            className="flex h-11 w-11 items-center justify-center rounded-xl border-2 border-pg-border bg-pg-surface text-pg-text transition-colors hover:bg-pg-cream focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pg-teal"
          >
            {exporting ? <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" /> : <MoreVertical className="h-5 w-5" aria-hidden="true" />}
          </button>
          {menuOpen && ReactDOM.createPortal(
            <div
              ref={menuListRef}
              role="menu"
              aria-label={`Actions for ${name}`}
              className="fixed z-[9999] w-56 max-w-[calc(100vw-1rem)] overflow-hidden rounded-xl border-2 border-pg-navy bg-pg-surface shadow-clay-navy"
              style={menuPos ? { top: menuPos.top, left: menuPos.left } : { top: 0, left: 0, visibility: 'hidden' }}
            >
              <MenuItem testId="deck-menu-rename" icon={<TextCursorInput className="h-4 w-4" />} label="Rename" onSelect={choose(onRename)} />
              <MenuItem testId="deck-menu-browse" icon={<Eye className="h-4 w-4" />} label="Browse all cards" onSelect={choose(onBrowse)} disabled={cardCount === 0} />
              <MenuItem testId="deck-menu-share" icon={<Share2 className="h-4 w-4" />} label="Share" onSelect={choose(onShare)} disabled={!online} hint={offlineHint} />
              <MenuItem
                testId="deck-menu-export"
                icon={<FileDown className="h-4 w-4" />}
                label={exporting ? 'Exporting…' : 'Export PDF'}
                onSelect={choose(onExport)}
                disabled={!online || exporting || cardCount === 0}
                hint={offlineHint}
              />
              <MenuItem testId="deck-menu-delete" icon={<Trash2 className="h-4 w-4" />} label="Delete" onSelect={choose(onDelete)} danger />
            </div>,
            document.getElementById('modal-root') ?? document.body,
          )}
        </div>
      </header>

      {(category || deck.tags.length > 0) && (
        <div className="flex min-w-0 flex-col gap-1.5">
          {category && (
            <span
              data-testid="deck-category"
              title={category}
              className="inline-block max-w-full self-start truncate rounded-full border border-pg-border/40 bg-pg-teal/15 px-2 py-0.5 font-body text-xs font-semibold text-pg-text"
            >
              {category}
            </span>
          )}
          <TagList tags={deck.tags} />
        </div>
      )}

      <ul className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 font-body text-sm text-pg-text-secondary">
        <li className="flex items-center gap-1.5">
          <Layers className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span data-testid="deck-card-count">
            {cardCount} {cardCount === 1 ? 'card' : 'cards'}
          </span>
        </li>
        {cardCount > 0 && (
          <li
            data-testid="deck-due"
            data-due={dueCount}
            className={cn('flex items-center gap-1.5', dueCount > 0 && 'font-semibold text-pg-text')}
          >
            {dueCount > 0 ? <Clock className="h-4 w-4 shrink-0" aria-hidden="true" /> : <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />}
            <span>{dueCount > 0 ? `${dueCount} due` : 'All caught up'}</span>
          </li>
        )}
        {deck.conflictCount > 0 && (
          <li data-testid="deck-to-review" className="flex items-center gap-1.5 font-semibold text-pg-text">
            <GitCompareArrows className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{deck.conflictCount} to review</span>
          </li>
        )}
        {deck.pending && (
          <li data-testid="deck-pending" className="flex items-center gap-1.5" title="Your changes are safe on this device and will be sent when the connection is back.">
            <HardDrive className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Saved on this device</span>
          </li>
        )}
      </ul>

      {/* Two rows, each as wide as the card: never side by side, never cut off. */}
      <div className={cn('mt-auto flex flex-col gap-2', compact ? 'pt-1' : 'pt-2')}>
        <button
          type="button"
          data-testid="card-start"
          onClick={() => onStart(deck)}
          className="pg-btn pg-btn-coral w-full justify-center"
        >
          <Play className="h-5 w-5 shrink-0" aria-hidden="true" />
          Start
        </button>
        <button
          type="button"
          data-testid="card-edit"
          onClick={() => onEdit(deck)}
          className="pg-btn pg-btn-outline w-full justify-center"
        >
          <Pencil className="h-5 w-5 shrink-0" aria-hidden="true" />
          Edit
        </button>
      </div>
    </article>
  );
};
