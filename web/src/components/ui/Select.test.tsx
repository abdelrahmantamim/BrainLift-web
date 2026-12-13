import { createRef, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Select } from './Select';

const OPTIONS = [
  { value: 'easy', label: 'Easy' },
  { value: 'medium', label: 'Medium' },
  { value: 'hard', label: 'Hard', disabled: true },
];

const LONG_LABEL =
  'Introduction to Organic Chemistry: Reaction Mechanisms, Stereochemistry and Spectroscopy for First-Year Students';

describe('Select', () => {
  it('renders a real select with its options', () => {
    render(<Select aria-label="Difficulty" options={OPTIONS} defaultValue="medium" />);
    const select = screen.getByRole('combobox', { name: 'Difficulty' });
    expect(select.tagName).toBe('SELECT');
    expect(select).toHaveValue('medium');
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Easy', 'Medium', 'Hard']);
    expect(screen.getByRole('option', { name: 'Hard' })).toBeDisabled();
  });

  it('accepts <option> children instead of the options prop', () => {
    render(
      <Select aria-label="Kind" defaultValue="b">
        <option value="a">Alpha</option>
        <option value="b">Beta</option>
      </Select>,
    );
    expect(screen.getByRole('combobox', { name: 'Kind' })).toHaveValue('b');
    expect(screen.getAllByRole('option')).toHaveLength(2);
  });

  it('shows the placeholder as a disabled first option while the value is empty', () => {
    render(<Select aria-label="Category" options={OPTIONS} placeholder="Choose one" value="" onChange={() => {}} />);
    const placeholder = screen.getByRole('option', { name: 'Choose one' }) as HTMLOptionElement;
    expect(placeholder).toBeDisabled();
    expect(placeholder.value).toBe('');
    expect(placeholder.selected).toBe(true);
    expect(screen.getAllByRole('option')[0]).toBe(placeholder);
  });

  it('reports changes and works as a controlled field', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    function Controlled() {
      const [value, setValue] = useState('easy');
      return (
        <Select
          aria-label="Difficulty"
          options={OPTIONS}
          value={value}
          onChange={(event) => {
            onChange(event.target.value);
            setValue(event.target.value);
          }}
        />
      );
    }
    render(<Controlled />);
    await user.selectOptions(screen.getByRole('combobox'), 'medium');
    expect(onChange).toHaveBeenCalledWith('medium');
    expect(screen.getByRole('combobox')).toHaveValue('medium');
  });

  it('forwards its ref and native attributes to the select (react-hook-form register)', () => {
    const ref = createRef<HTMLSelectElement>();
    render(<Select ref={ref} name="level" id="level" required options={OPTIONS} aria-label="Level" />);
    expect(ref.current).toBe(screen.getByRole('combobox'));
    expect(ref.current).toHaveAttribute('name', 'level');
    expect(ref.current).toHaveAttribute('id', 'level');
    expect(ref.current).toBeRequired();
  });

  it('is found by its <label>', () => {
    render(
      <>
        <label htmlFor="deck">Deck</label>
        <Select id="deck" options={OPTIONS} />
      </>,
    );
    expect(screen.getByLabelText('Deck').tagName).toBe('SELECT');
  });

  it('draws one arrow compartment that never takes clicks or announces itself', () => {
    const { container } = render(<Select aria-label="Difficulty" options={OPTIONS} />);
    const arrows = container.querySelectorAll('[data-dropdown-arrow]');
    expect(arrows).toHaveLength(1);
    expect(arrows[0]).toHaveAttribute('aria-hidden', 'true');
    expect(arrows[0].className).toContain('pointer-events-none');
    // The forms plugin paints its own chevron on every select; it must be switched off.
    expect(screen.getByRole('combobox').className).toContain('bg-none');
    expect(screen.getByRole('combobox').className).toContain('appearance-none');
  });

  it('fills its container, can shrink to a 320px screen and truncates a long label', () => {
    const { container } = render(
      <div style={{ width: 288 }}>
        <Select aria-label="Deck" options={[{ value: 'long', label: LONG_LABEL }]} defaultValue="long" />
      </div>,
    );
    const wrapper = container.querySelector('[data-dropdown]') as HTMLElement;
    const select = screen.getByRole('combobox');
    // No fixed or minimum width anywhere: the wrapper is the only thing that sizes the control.
    for (const element of [wrapper, select]) {
      expect(element.className).toContain('min-w-0');
      expect(element.className).not.toMatch(/(?:^|\s)w-(?:\d|\[)|(?:^|\s)min-w-(?:[1-9]|\[)/);
    }
    expect(wrapper.className).toContain('w-full');
    expect(wrapper.className).toContain('overflow-hidden');
    expect(select.className).toContain('truncate');
    // Text keeps clear of the arrow compartment (w-11 = 44px, a full touch target).
    expect(select.className).toContain('pr-14');
    expect(container.querySelector('[data-dropdown-arrow]')?.className).toContain('w-11');
    expect(screen.getByRole('option')).toHaveTextContent(LONG_LABEL);
  });

  it('uses theme colours only, so dark mode follows the palette', () => {
    const { container } = render(<Select aria-label="Difficulty" options={OPTIONS} />);
    const wrapper = container.querySelector('[data-dropdown]') as HTMLElement;
    const select = screen.getByRole('combobox');
    expect(wrapper.className).toContain('bg-pg-surface');
    expect(wrapper.className).toContain('border-pg-border');
    expect(select.className).toContain('text-pg-text');
    expect(select.className).toContain('bg-transparent');
    // Fixed light colours would stay light on the dark surface.
    expect(`${wrapper.className} ${select.className}`).not.toMatch(/\b(?:bg-white|text-black|text-gray-\d+|bg-gray-\d+)\b/);
  });

  it('disabled: not operable, and looks it', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const { container } = render(<Select aria-label="Difficulty" options={OPTIONS} disabled onChange={onChange} />);
    const select = screen.getByRole('combobox');
    expect(select).toBeDisabled();
    await user.selectOptions(select, 'medium').catch(() => undefined);
    expect(onChange).not.toHaveBeenCalled();
    expect((container.querySelector('[data-dropdown]') as HTMLElement).className).toContain('opacity-60');
  });

  it('invalid: marked for assistive technology and drawn with the error border', () => {
    const { container, rerender } = render(<Select aria-label="Difficulty" options={OPTIONS} invalid />);
    const wrapper = container.querySelector('[data-dropdown]') as HTMLElement;
    expect(screen.getByRole('combobox')).toHaveAttribute('aria-invalid', 'true');
    expect(wrapper.className).toContain('border-red-500');
    expect(wrapper.className).not.toContain('border-pg-border');
    expect(container.querySelector('[data-dropdown-arrow]')?.className).toContain('border-red-500');

    rerender(<Select aria-label="Difficulty" options={OPTIONS} />);
    expect(screen.getByRole('combobox')).not.toHaveAttribute('aria-invalid');
  });

  it('puts className on the select and wrapperClassName on the wrapper', () => {
    const { container } = render(
      <Select aria-label="Difficulty" options={OPTIONS} className="font-bold" wrapperClassName="max-w-xs" />,
    );
    expect(screen.getByRole('combobox').className).toContain('font-bold');
    expect((container.querySelector('[data-dropdown]') as HTMLElement).className).toContain('max-w-xs');
  });
});
