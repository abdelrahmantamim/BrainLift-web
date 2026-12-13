import type { SelectOption } from '@/components/ui/Select';

/** The study levels offered at sign-up and on the profile-completion step. */
export const STUDY_LEVELS: SelectOption[] = [
  { value: 'elementary', label: 'Elementary' },
  { value: 'middle_school', label: 'Middle School' },
  { value: 'high_school', label: 'High School' },
  { value: 'college', label: 'College' },
  { value: 'adult', label: 'Adult Learner' },
];

export function isStudyLevel(value: unknown): boolean {
  return typeof value === 'string' && STUDY_LEVELS.some((level) => level.value === value);
}
