-- File storage: processing state on files, and idempotent uploads.
--
-- files.path holds the storage key of the original (see server/storage). The
-- previous system deleted the original once its text had been split into
-- file_chunks, so older rows keep a path whose object no longer exists; that is
-- expected and needs no change here.

-- 1. Whether a file's text could be extracted, and why not when it could not.
ALTER TABLE files ADD COLUMN IF NOT EXISTS processing_status text;
ALTER TABLE files ADD COLUMN IF NOT EXISTS processing_error text;

-- 2. Chunks that were never file content. Earlier versions stored a notice as
--    the text of a presentation they could not read, and an error message as
--    the text of an image they could not process. Remove them so nothing is
--    generated from them; the files become "failed" in step 3.
DELETE FROM file_chunks
WHERE content LIKE '[PowerPoint Presentation: %'
  AND content LIKE '%The file has been uploaded successfully but text extraction is limited.%';

DELETE FROM file_chunks
WHERE content LIKE 'Failed to process image: %'
  AND metadata ->> 'type' = 'error';

-- 3. Give every existing file a status: text chunks mean extraction worked.
UPDATE files f
SET processing_status = 'completed'
WHERE f.processing_status IS NULL
  AND EXISTS (SELECT 1 FROM file_chunks c WHERE c.file_id = f.id);

UPDATE files f
SET processing_status = 'failed',
    processing_error = 'No text could be extracted from this file.'
WHERE f.processing_status IS NULL;

ALTER TABLE files ALTER COLUMN processing_status SET DEFAULT 'processing';
ALTER TABLE files ALTER COLUMN processing_status SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'files_processing_status_check' AND conrelid = 'files'::regclass
  ) THEN
    ALTER TABLE files
      ADD CONSTRAINT files_processing_status_check
      CHECK (processing_status IN ('processing', 'completed', 'failed'));
  END IF;
END $$;

-- 4. Idempotent uploads. A client that repeats POST /api/files/upload with the
--    same Idempotency-Key (after a timeout, a retry on 503, a double tap) gets
--    the first response back instead of a second copy of the file. One row per
--    user and key: claimed while the upload runs, then holding its response.
--    Rows are only useful for a day and are purged by the server.
CREATE TABLE IF NOT EXISTS upload_idempotency_keys (
  user_id         uuid        NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  idempotency_key text        NOT NULL,
  status          text        NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'completed')),
  response_status integer,
  response_body   jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz,
  PRIMARY KEY (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS upload_idempotency_keys_created_at_idx
  ON upload_idempotency_keys (created_at);
