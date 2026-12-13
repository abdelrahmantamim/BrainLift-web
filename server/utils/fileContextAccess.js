/**
 * The Tutor receives a "file context" from the browser: ids of the files (or
 * of the files in a folder) a question is about. Those ids come from the
 * request, so before any text is read for them they are checked against the
 * files the signed-in student owns. Nothing here trusts the request.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isId = (value) => typeof value === 'string' && UUID.test(value);

function idsOf(list) {
  return Array.isArray(list) ? list.map((entry) => entry?.id).filter(isId) : [];
}

/** True for the two shapes that carry a list of files rather than one file. */
function isListContext(context) {
  return (context.type === 'multiple' && Array.isArray(context.files))
    || (context.type === 'folder' && Array.isArray(context.processedFiles));
}

/**
 * Returns `{ context, denied }`.
 *  - `context` is a copy of the request's file context that names only files
 *    owned by `userId` (or `null` when the request carried none).
 *  - `denied` is true when the request named a single file the student does
 *    not own (or that no longer exists); the caller answers 404.
 * Files in a list that are not the student's are dropped silently.
 * A database failure is thrown, never read as "no files".
 */
export async function ownFileContext(db, requested, userId) {
  if (!requested || typeof requested !== 'object') return { context: null, denied: false };

  const list = isListContext(requested);
  const wanted = new Set([...idsOf(requested.files), ...idsOf(requested.processedFiles)]);
  if (!list && isId(requested.id)) wanted.add(requested.id);

  let owned = new Set();
  if (wanted.size > 0) {
    const { data, error } = await db
      .from('files')
      .select('id')
      .eq('user_id', userId)
      .in('id', [...wanted]);
    if (error) throw error;
    owned = new Set((data || []).map((row) => String(row.id).toLowerCase()));
  }

  // Ids are compared without regard to letter case, as the database does.
  const mine = (id) => typeof id === 'string' && owned.has(id.toLowerCase());
  const keep = (entries) => (Array.isArray(entries) ? entries.filter((entry) => mine(entry?.id)) : entries);
  const context = { ...requested };
  if (Array.isArray(requested.files)) context.files = keep(requested.files);
  if (Array.isArray(requested.processedFiles)) context.processedFiles = keep(requested.processedFiles);

  if (!list && requested.id !== undefined && requested.id !== null && !mine(requested.id)) {
    return { context: null, denied: true };
  }
  return { context, denied: false };
}

export const FILE_CONTEXT_DENIED = {
  error: { message: 'That file is no longer available. Choose another file and try again.', code: 'FILE_NOT_FOUND' },
};
