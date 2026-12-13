import { forwardRef, type ReactNode, type SelectHTMLAttributes } from 'react';
import { ChevronDown } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'size'> {
  /** Options to render. Alternatively pass `<option>` children. */
  options?: SelectOption[];
  /** Shown as a disabled first option when the value is empty. */
  placeholder?: string;
  /** Draws the error border. */
  invalid?: boolean;
  /** Classes for the outer wrapper (width, margins). The control fills the wrapper. */
  wrapperClassName?: string;
  children?: ReactNode;
}

/**
 * The app's dropdown. A real `<select>` (so keyboard, screen readers, mobile
 * pickers and react-hook-form's `register` all work) drawn with a separate
 * arrow compartment on the right, so it reads as a dropdown rather than as a
 * button or a text field.
 */
export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { options, placeholder, invalid, className, wrapperClassName, children, disabled, ...rest },
  ref,
) {
  return (
    <div
      data-dropdown=""
      className={cn(
        'relative flex w-full min-w-0 items-stretch overflow-hidden rounded-xl border-2 bg-pg-surface transition-colors',
        // Keyboard focus needs more than a border that changes colour.
        'focus-within:shadow-[0_0_0_3px_rgba(255,107,107,0.25)]',
        invalid ? 'border-red-500' : 'border-pg-border focus-within:border-pg-coral',
        disabled && 'cursor-not-allowed opacity-60',
        wrapperClassName,
      )}
    >
      <select
        ref={ref}
        disabled={disabled}
        aria-invalid={invalid || undefined}
        className={cn(
          // bg-none removes the chevron @tailwindcss/forms paints on every
          // select; the arrow compartment below is the only arrow. 16px text
          // on phones, because iOS zooms the page when a smaller field is focused.
          'min-w-0 flex-1 cursor-pointer appearance-none truncate border-0 bg-transparent bg-none py-2.5 pl-3.5 pr-14 text-base text-pg-text md:text-sm',
          'focus:outline-none focus:ring-0 disabled:cursor-not-allowed',
          className,
        )}
        {...rest}
      >
        {placeholder !== undefined && (
          <option value="" disabled>
            {placeholder}
          </option>
        )}
        {options
          ? options.map((option) => (
              <option key={option.value} value={option.value} disabled={option.disabled}>
                {option.label}
              </option>
            ))
          : children}
      </select>
      <span
        aria-hidden="true"
        data-dropdown-arrow=""
        className={cn(
          'pointer-events-none absolute inset-y-0 right-0 flex w-11 items-center justify-center border-l-2',
          'bg-pg-cream text-pg-text dark:bg-white/5',
          invalid ? 'border-red-500' : 'border-pg-border',
        )}
      >
        <ChevronDown className="h-4 w-4" />
      </span>
    </div>
  );
});
