import { describe, expect, it } from 'vitest';
import { buildGenerationParams, generationErrorMessage, initialGenerationForm, validateGeneration, type GenerationForm } from './quizGeneration';

const form = (overrides: Partial<GenerationForm> = {}): GenerationForm => ({ ...initialGenerationForm(), ...overrides });

describe('validateGeneration', () => {
  it('checks only the chosen mode', () => {
    // Everything empty: each mode complains about its own field and nothing else.
    expect(validateGeneration('topic', form())).toEqual({ topic: expect.any(String) });
    expect(validateGeneration('files', form())).toEqual({ fileIds: expect.any(String) });
    expect(validateGeneration('notes', form())).toEqual({ notes: expect.any(String) });
  });

  it('accepts a valid form per mode', () => {
    expect(validateGeneration('topic', form({ topic: 'Photosynthesis' }))).toEqual({});
    expect(validateGeneration('files', form({ fileIds: ['f1'] }))).toEqual({});
    expect(validateGeneration('notes', form({ notes: 'Mitochondria are the powerhouse of the cell.' }))).toEqual({});
  });

  it('rejects a too-short topic, whitespace-only notes and over-long notes', () => {
    expect(validateGeneration('topic', form({ topic: ' ab ' })).topic).toBeDefined();
    expect(validateGeneration('notes', form({ notes: '          ' })).notes).toBeDefined();
    expect(validateGeneration('notes', form({ notes: 'x'.repeat(100_001) })).notes).toMatch(/at most/);
  });

  it('keeps the question count between 5 and 10', () => {
    for (const questionCount of ['4', '11', '', 'abc', '7.5']) {
      expect(validateGeneration('topic', form({ topic: 'Cells', questionCount })).questionCount).toBeDefined();
    }
    for (const questionCount of ['5', '10']) {
      expect(validateGeneration('topic', form({ topic: 'Cells', questionCount }))).toEqual({});
    }
  });
});

describe('buildGenerationParams', () => {
  it('sends notes as { type: "notes", content }', () => {
    const params = buildGenerationParams('notes', form({ notes: '  My pasted notes about cells.  ', topic: 'ignored', fileIds: ['ignored'], questionCount: '6', difficulty: 'hard' }));
    expect(params).toEqual({
      type: 'notes',
      content: 'My pasted notes about cells.',
      questionCount: 6,
      difficulty: 'hard',
      languagePreference: 'auto-detect-default-english',
    });
  });

  it('sends only the topic for topic mode and only the files for files mode', () => {
    const filled = form({ topic: ' Cells ', notes: 'some notes here', fileIds: ['f1', 'f2'], instructions: ' focus on chapter 3 ' });
    expect(buildGenerationParams('topic', filled)).toEqual({
      type: 'topic',
      topic: 'Cells',
      questionCount: 10,
      difficulty: 'medium',
      customInstructions: 'focus on chapter 3',
      languagePreference: 'auto-detect-default-english',
    });
    const files = buildGenerationParams('files', filled);
    expect(files).toMatchObject({ type: 'files', fileIds: ['f1', 'f2'] });
    expect(files).not.toHaveProperty('topic');
    expect(files).not.toHaveProperty('content');
  });

  it('pre-selects a file passed from the Files page', () => {
    expect(initialGenerationForm('file-9').fileIds).toEqual(['file-9']);
    expect(initialGenerationForm(null).fileIds).toEqual([]);
  });
});

describe('generationErrorMessage', () => {
  const httpError = (status: number, error?: { code?: string; message?: string }) => ({ response: { status, data: { error } } });

  it('shows the server’s own message when a file has no readable text', () => {
    expect(generationErrorMessage(httpError(422, { code: 'FILE_TEXT_UNAVAILABLE', message: 'No text could be read from "scan.pdf".' }))).toBe('No text could be read from "scan.pdf".');
    expect(generationErrorMessage(httpError(422, { code: 'FILE_TEXT_UNAVAILABLE' }))).toMatch(/couldn't read any text/i);
  });

  it('asks to try again when the AI returned an unusable quiz', () => {
    expect(generationErrorMessage(httpError(502, { code: 'QUIZ_GENERATION_INVALID', message: 'internal detail' }))).toMatch(/try again/i);
    expect(generationErrorMessage(httpError(502))).toMatch(/try again/i);
  });

  it('explains a network failure without calling it a server error', () => {
    expect(generationErrorMessage(new Error('Network Error'))).toMatch(/connection/i);
  });

  it('falls back to the server message, then to a generic one', () => {
    expect(generationErrorMessage(httpError(500, { message: 'Failed to generate quiz' }))).toBe('Failed to generate quiz');
    expect(generationErrorMessage(httpError(500))).toMatch(/try again/i);
    expect(generationErrorMessage(httpError(422, { message: 'Notes must be at least 10 characters' }))).toBe('Notes must be at least 10 characters');
  });
});
