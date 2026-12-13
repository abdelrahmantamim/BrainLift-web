import { afterEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  // No document-conversion tools: only the built-in parsers run.
  process.env.MARKITDOWN_PATH = 'brainlift-test-no-markitdown';
  process.env.PYTHON_PATH = 'brainlift-test-no-python';
  delete process.env.UNIFIED_PARSER_URL;
});

import { createRequire } from 'node:module';
import { UnifiedContentExtractor } from '../utils/unifiedContentExtractor.js';

const require = createRequire(import.meta.url);
const fileProcessor = require('../services/fileProcessor.cjs');
const markitdownService = require('../services/markitdownService.cjs');

const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const PLACEHOLDER = /sample (educational )?content|PowerPoint Presentation:|uploaded successfully|text extraction is limited|pending processing|Failed to process image/i;

const OLD_PPTX_NOTICE = '[PowerPoint Presentation: deck.pptx]\n\nPowerPoint file processing service is temporarily unavailable. The file has been uploaded successfully but text extraction is limited.';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('text extraction never substitutes content', () => {
  it('a presentation that cannot be converted yields an error, not a notice stored as text', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const buffer = Buffer.from('PK\u0003\u0004 not a real presentation');

    const outcome = await fileProcessor.extractForStorage(buffer, PPTX, 'deck.pptx');
    expect(outcome.ok).toBe(false);
    expect(outcome.chunks).toEqual([]);
    expect(outcome.textLength).toBe(0);
    expect(outcome.error).toMatch(/could not be extracted from this presentation/i);
    expect(outcome.error).not.toMatch(PLACEHOLDER);

    const error = await fileProcessor.processFile(buffer, PPTX, 'deck.pptx').catch((e) => e);
    expect(error).toBeInstanceOf(fileProcessor.TextExtractionError);
    expect(error).toMatchObject({ code: 'FILE_TEXT_UNAVAILABLE', status: 422, fileName: 'deck.pptx' });

    const legacy = await fileProcessor.processFile(buffer, 'application/vnd.ms-powerpoint', 'old.ppt').catch((e) => e);
    expect(legacy).toBeInstanceOf(fileProcessor.TextExtractionError);
  });

  it('keeps a short but real conversion result for a presentation', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(markitdownService, 'checkHealth').mockResolvedValue(true);
    vi.spyOn(markitdownService, 'convertToMarkdown').mockResolvedValue({
      content: '# Cell biology\n\nThe nucleus stores DNA.',
      metadata: {},
    });

    const outcome = await fileProcessor.extractForStorage(Buffer.from('PK\u0003\u0004'), PPTX, 'short.pptx');
    expect(outcome.ok).toBe(true);
    expect(outcome.chunks.map((chunk) => chunk.content).join('\n')).toContain('The nucleus stores DNA.');
  });

  it('extracts plain text and reports the specific reason when a document cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const text = await fileProcessor.extractForStorage(Buffer.from('Osmosis moves water across a membrane.'), 'text/plain', 'a.txt');
    expect(text).toMatchObject({ ok: true });
    expect(text.chunks[0].content).toBe('Osmosis moves water across a membrane.');

    const blank = await fileProcessor.extractForStorage(Buffer.from(' \n \t'), 'text/plain', 'blank.txt');
    expect(blank).toEqual({ ok: false, chunks: [], textLength: 0, error: 'No text could be extracted from this file.' });

    const pdf = await fileProcessor.extractForStorage(Buffer.from('%PDF-1.4 broken'), 'application/pdf', 'broken.pdf');
    expect(pdf).toMatchObject({ ok: false, chunks: [], error: 'This PDF could not be read. It may be damaged or password-protected.' });

    const doc = await fileProcessor.extractForStorage(Buffer.from('not a word file'), 'application/msword', 'old.doc');
    expect(doc.ok).toBe(false);
    expect(doc.error).toMatch(/Word document could not be read/);

    const unknown = await fileProcessor.extractForStorage(Buffer.from('x'), 'application/x-something', 'thing.bin');
    expect(unknown).toMatchObject({ ok: false, error: 'Text extraction is not available for this type of file.' });
  });

  it('sanitizeChunks keeps only real content in a form the database accepts', () => {
    const image = { content: JSON.stringify({ type: 'image', base64: 'AAAA', ocrData: { text: '' } }), metadata: { type: 'image' } };
    const kept = fileProcessor.sanitizeChunks([
      { content: 'Real text with a NUL\u0000 inside', metadata: { type: 'text' } },
      { content: 'Failed to process image: boom', metadata: { type: 'error' } },
      { content: OLD_PPTX_NOTICE, metadata: {} },
      { content: '   \n ', metadata: {} },
      { content: '', metadata: {} },
      null,
      { content: { structured: true } },
      image,
    ]);
    expect(kept.map((chunk) => chunk.content)).toEqual([
      'Real text with a NUL inside',
      '{"structured":true}',
      image.content,
    ]);
    expect(kept.every((chunk) => typeof chunk.metadata === 'object')).toBe(true);
  });

  it('counts only readable text: not picture data, not error notes, not old notices', () => {
    const picture = (text) => ({ content: JSON.stringify({ type: 'image', base64: 'A'.repeat(5000), ocrData: { text } }), metadata: { type: 'image' } });
    expect(fileProcessor.usableTextLength([picture('')])).toBe(0);
    expect(fileProcessor.usableTextLength([picture('   ')])).toBe(0);
    expect(fileProcessor.usableTextLength([picture('E = mc²')])).toBe(7);
    expect(fileProcessor.usableTextLength([{ content: '{not json', metadata: { type: 'image' } }])).toBe(0);
    expect(fileProcessor.usableTextLength([{ content: 'Failed to process image: x', metadata: { type: 'error' } }])).toBe(0);
    expect(fileProcessor.usableTextLength([{ content: OLD_PPTX_NOTICE, metadata: {} }])).toBe(0);
    expect(fileProcessor.usableTextLength([{ content: ' abc ', metadata: {} }, picture('de')])).toBe(5);
    expect(fileProcessor.usableTextLength([])).toBe(0);
    expect(fileProcessor.usableTextLength(undefined)).toBe(0);
  });

  it('recognises the notices older versions stored, and nothing else', () => {
    expect(fileProcessor.isPlaceholderText(OLD_PPTX_NOTICE)).toBe(true);
    expect(fileProcessor.isPlaceholderText(
      "[PowerPoint Presentation: a.pptx]\n\nPowerPoint file processing encountered an error: Cannot find module. The file has been uploaded successfully but text extraction is limited.",
    )).toBe(true);
    expect(fileProcessor.isPlaceholderText('Failed to process image: timeout')).toBe(true);
    expect(fileProcessor.isPlaceholderText('File "a.pdf" is pending processing. Please wait for processing to complete or trigger reprocessing.')).toBe(true);
    expect(fileProcessor.isPlaceholderText('[PowerPoint Presentation: history of slides] is the title of chapter 3.')).toBe(false);
    expect(fileProcessor.isPlaceholderText('Students failed to process image formation in lenses.')).toBe(false);
    expect(fileProcessor.isPlaceholderText(null)).toBe(false);
  });
});

describe('content extractor chunk handling', () => {
  const extractor = new UnifiedContentExtractor();
  const options = { fileName: 'a.png', fileType: 'image/png', includeImages: false, includeMetadata: true, purpose: 'quiz' };

  it('never returns error notes, old notices or raw picture JSON as text', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = extractor.processChunks([
      { content: 'Failed to process image: boom', metadata: { type: 'error' } },
      { content: OLD_PPTX_NOTICE, metadata: {} },
      { content: JSON.stringify({ type: 'image', base64: 'AAAA', ocrData: { text: '' } }), metadata: { type: 'image' } },
      { content: '{"type":"image","base64":"AAAA', metadata: { type: 'image' } }, // truncated JSON
      { content: null, metadata: {} },
    ], options);

    expect(result.extractedData.text).toBe('');
    expect(result.content).toEqual([]);
    expect(JSON.stringify(result.content)).not.toContain('base64');
  });

  it('uses OCR text from an image chunk and tolerates structured chunks that are plain text', () => {
    const result = extractor.processChunks([
      { content: 'Newton’s second law: F = ma.', metadata: { type: 'text', source: 'fast_ocr' } },
      { content: 'Table with 2 columns and 1 rows:\nHeaders: a | b\nRow 1: 1 | 2', metadata: { type: 'table' } },
      { content: 'Exercise: compute the force.', metadata: '{"type":"exercise"}' }, // metadata stored as a string
      { content: JSON.stringify({ type: 'image', base64: 'AAAA', ocrData: { text: 'Units are newtons.', language: 'en' } }), metadata: { type: 'image' } },
    ], options);

    expect(result.extractedData.text).toContain('Newton’s second law: F = ma.');
    expect(result.extractedData.text).toContain('Headers: a | b');
    expect(result.extractedData.text).toContain('Exercise: compute the force.');
    expect(result.extractedData.text).toContain('Units are newtons.');
    expect(result.extractedData.text).not.toContain('AAAA');
    expect(result.extractedData.images).toEqual([]); // includeImages: false
  });
});
