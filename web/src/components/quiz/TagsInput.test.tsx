import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TagsInput } from './TagsInput';

function Harness({ initial = [], onChange }: { initial?: string[]; onChange?: (tags: string[]) => void }) {
  const [tags, setTags] = useState(initial);
  return (
    <TagsInput
      testId="tags"
      aria-label="Tags"
      value={tags}
      onChange={(next) => {
        setTags(next);
        onChange?.(next);
      }}
    />
  );
}

const chips = () => screen.queryAllByTestId('tag-chip').map((chip) => chip.textContent?.replace(/×|Remove.*/g, '').trim());

describe('TagsInput', () => {
  it('lets a comma and a space be typed — the text is only parsed on comma, Enter or blur', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const input = screen.getByTestId('tags');
    await user.type(input, 'organic chem');
    // Still plain text: nothing is eaten while typing.
    expect(input).toHaveValue('organic chem');
    expect(chips()).toEqual([]);
    await user.type(input, ',');
    expect(chips()).toEqual(['organic chem']);
    expect(input).toHaveValue('');
    await user.type(input, 'acids{Enter}');
    expect(chips()).toEqual(['organic chem', 'acids']);
    await user.type(input, 'bases');
    fireEvent.blur(input);
    expect(chips()).toEqual(['organic chem', 'acids', 'bases']);
  });

  it('splits pasted comma-separated text and drops blanks and duplicates', () => {
    const onChange = vi.fn();
    render(<Harness initial={['acids']} onChange={onChange} />);
    const input = screen.getByTestId('tags');
    fireEvent.change(input, { target: { value: ' bases , , Acids,  salts ' } });
    fireEvent.blur(input);
    expect(onChange).toHaveBeenLastCalledWith(['acids', 'bases', 'salts']);
  });

  it('does not report a change when nothing was typed', () => {
    const onChange = vi.fn();
    render(<Harness initial={['acids']} onChange={onChange} />);
    fireEvent.blur(screen.getByTestId('tags'));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('removes a tag with its button, or the last one with Backspace in an empty field', async () => {
    const user = userEvent.setup();
    render(<Harness initial={['acids', 'bases', 'salts']} />);
    await user.click(screen.getByRole('button', { name: /remove.*bases/i }));
    expect(chips()).toEqual(['acids', 'salts']);
    await user.click(screen.getByTestId('tags'));
    await user.keyboard('{Backspace}');
    expect(chips()).toEqual(['acids']);
  });

  it('does not submit the surrounding form on Enter', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <Harness />
      </form>,
    );
    await user.type(screen.getByTestId('tags'), 'acids{Enter}');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(chips()).toEqual(['acids']);
  });
});
