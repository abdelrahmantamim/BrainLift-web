import React, { useId, useState } from 'react';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { normalizeTags, parseTags } from './quizEditor';

interface TagsInputProps {
  value: string[];
  onChange: (tags: string[]) => void;
  placeholder?: string;
  className?: string;
  /** `data-testid` of the text field. */
  testId?: string;
  'aria-label'?: string;
  id?: string;
}

/**
 * Tags as chips plus a free-text field. The text is the student's own until
 * they finish a tag (comma, Enter or leaving the field) — it is never
 * rewritten while they type, so multi-word tags and several tags in a row
 * both work.
 */
export const TagsInput: React.FC<TagsInputProps> = ({ value, onChange, placeholder, className, testId, id, ...rest }) => {
  const [text, setText] = useState('');
  const hintId = useId();

  const commit = (raw: string) => {
    const added = parseTags(raw);
    if (added.length === 0) return;
    const next = normalizeTags([...value, ...added]);
    if (next.length !== value.length) onChange(next);
  };

  const handleChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const next = event.target.value;
    const lastComma = next.lastIndexOf(',');
    if (lastComma === -1) {
      setText(next);
      return;
    }
    // Everything before the last comma is finished; what follows is still being typed.
    commit(next.slice(0, lastComma));
    setText(next.slice(lastComma + 1).replace(/^\s+/, ''));
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      // Enter finishes a tag; it must not submit the surrounding form.
      event.preventDefault();
      commit(text);
      setText('');
    } else if (event.key === 'Backspace' && text === '' && value.length > 0) {
      onChange(value.slice(0, -1));
    }
  };

  const handleBlur = () => {
    if (!text.trim()) return;
    commit(text);
    setText('');
  };

  return (
    <div className={cn('min-w-0', className)}>
      <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-xl border-2 border-[color:var(--pg-border)] bg-pg-surface px-3 py-2 focus-within:border-pg-coral">
        {value.map((tag) => (
          <span
            key={tag}
            data-testid="tag-chip"
            className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-pg-navy bg-pg-cream py-0.5 pl-3 pr-1 text-sm font-body text-pg-navy"
          >
            <span className="min-w-0 truncate" title={tag}>
              {tag}
            </span>
            <button
              type="button"
              onClick={() => onChange(value.filter((t) => t !== tag))}
              aria-label={`Remove tag ${tag}`}
              className="shrink-0 rounded-full p-1 hover:bg-pg-navy/10"
            >
              <X aria-hidden="true" className="h-3 w-3" />
            </button>
          </span>
        ))}
        <input
          id={id}
          type="text"
          value={text}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onBlur={handleBlur}
          placeholder={value.length === 0 ? (placeholder ?? 'e.g. physics, organic chemistry') : 'Add a tag'}
          aria-describedby={hintId}
          aria-label={rest['aria-label']}
          data-testid={testId}
          autoComplete="off"
          className="min-w-[8rem] flex-1 border-0 bg-transparent p-1 text-sm font-body text-pg-text placeholder:text-pg-text-secondary focus:outline-none focus:ring-0"
        />
      </div>
      <p id={hintId} className="mt-1 text-xs font-body text-pg-text-secondary">
        Press Enter or type a comma to add a tag.
      </p>
    </div>
  );
};
