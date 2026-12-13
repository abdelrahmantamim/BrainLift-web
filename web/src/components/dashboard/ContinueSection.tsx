import React from 'react';
import { Link } from 'react-router-dom';
import { BookOpen, BrainCircuit, ChevronRight } from 'lucide-react';
import { useResumeItems, type ResumeItem } from '@/sync';

const MAX_ITEMS = 3;

const KIND_LABEL: Record<ResumeItem['kind'], string> = {
  quiz: 'Quiz',
  flashcards: 'Flashcards',
};

/**
 * "Continue where you left off": the quizzes and study sessions this device
 * has in progress. It reads the local store, so it works offline, and it is
 * deliberately small when there is nothing to resume.
 */
export const ContinueSection: React.FC = () => {
  const items = useResumeItems();
  const latest = [...items].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_ITEMS);

  return (
    <section aria-labelledby="continue-heading" data-testid="continue-section" className="space-y-3">
      <h2 id="continue-heading" className="text-xl font-heading font-bold text-pg-navy">
        Continue where you left off
      </h2>

      {latest.length === 0 ? (
        <p data-testid="continue-empty" className="text-sm font-body text-pg-text-secondary">
          Nothing in progress. Start with{' '}
          <Link to="/flashcards" className="font-semibold text-pg-navy underline underline-offset-2 hover:text-pg-coral">
            Flashcards
          </Link>{' '}
          or{' '}
          <Link to="/quizzes" className="font-semibold text-pg-navy underline underline-offset-2 hover:text-pg-coral">
            Quizzes
          </Link>
          .
        </p>
      ) : (
        <ul className="grid grid-cols-1 gap-3 md:grid-cols-3">
          {latest.map((item) => {
            const Icon = item.kind === 'quiz' ? BrainCircuit : BookOpen;
            return (
              <li key={`${item.kind}:${item.id}`} className="min-w-0">
                <Link
                  to={item.href}
                  data-testid="continue-item"
                  data-kind={item.kind}
                  className="flex h-full min-w-0 items-center gap-3 rounded-2xl border-2 border-[color:var(--pg-border)] bg-pg-surface p-3 transition-colors hover:bg-pg-cream focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pg-coral"
                >
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border-2 border-pg-navy bg-pg-teal">
                    <Icon aria-hidden="true" className="h-4 w-4 text-white" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-heading font-semibold text-pg-navy">{item.title}</span>
                    <span className="block truncate text-sm font-body text-pg-text-secondary">
                      {KIND_LABEL[item.kind]}
                      {item.detail ? ` · ${item.detail}` : ''}
                    </span>
                  </span>
                  <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0 text-pg-text-secondary" />
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
};

export default ContinueSection;
