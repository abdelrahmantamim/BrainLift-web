import React, { useId, useState } from 'react';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { normalizeTags } from './editor/deckEditorModel';

/** What the sync server accepts for a deck (server/sync/mergeCore.js). */
const MAX_TAGS = 100;
const MAX_TAG_LENGTH = 500;

interface TagsInputProps {
  tags: readonly string[];
  onChange: (tags: string[]) => void;
  /** `data-testid` of the text field. Chips get `<testId>-chip`, their buttons `<testId>-remove`. */
  testId?: string;
  label?: string;
  className?: string;
}

/**
 * Tags as removable chips with a field to add more. Enter or a comma adds
 * the typed tag, as does leaving the field; Backspace in the empty field
 * removes the last one. The remove button of every chip is always visible.
 */
export const TagsInput: React.FC<TagsInputProps> = ({ tags, onChange, testId = 'tags-input', label = 'Tags', className }) => {
  const [text, setText] = useState('');
  const inputId = useId();

  const add = (raw: string) => {
    const parts = raw.split(',');
    const next = normalizeTags([...tags, ...parts.map((part) => part.slice(0, MAX_TAG_LENGTH))]).slice(0, MAX_TAGS);
    setText('');
    if (next.length !== tags.length) onChange(next);
  };

  return (
    <div className={cn('min-w-0', className)}>
      <label htmlFor={inputId} className="mb-2 block font-body text-sm font-medium text-pg-navy">
        {label}
      </label>
      <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-xl border-2 border-pg-border bg-pg-surface p-2 focus-within:border-pg-coral">
        {tags.map((tag, index) => (
          <span
            key={`${index}:${tag}`}
            data-testid={`${testId}-chip`}
            className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border border-pg-border/40 bg-pg-lilac/15 py-0.5 pl-3 pr-1 font-body text-sm text-pg-text"
          >
            <span className="truncate" title={tag}>
              {tag}
            </span>
            <button
              type="button"
              data-testid={`${testId}-remove`}
              aria-label={`Remove tag ${tag}`}
              onClick={() => onChange(tags.filter((_, at) => at !== index))}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-pg-text transition-colors hover:bg-pg-cream"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </span>
        ))}
        <input
          id={inputId}
          type="text"
          data-testid={testId}
          value={text}
          placeholder={tags.length === 0 ? 'Add a tag and press Enter' : 'Add a tag'}
          onChange={(event) => {
            const value = event.target.value;
            if (value.includes(',')) add(value);
            else setText(value);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              if (text.trim()) add(text);
            } else if (event.key === 'Backspace' && text === '' && tags.length > 0) {
              onChange(tags.slice(0, -1));
            }
          }}
          onBlur={() => {
            if (text.trim()) add(text);
          }}
          className="min-w-[8rem] flex-1 border-0 bg-transparent px-2 py-1.5 font-body text-sm text-pg-text placeholder:text-pg-text-secondary focus:outline-none focus:ring-0"
        />
      </div>
    </div>
  );
};
