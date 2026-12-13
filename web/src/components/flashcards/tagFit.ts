/**
 * How many tags may stay visible so that the chips (and the "+N" chip that
 * stands for the hidden ones) fit in `maxLines` rows.
 *
 * `itemTops` are the top offsets of the rendered chips in order: first the
 * `tagCount` tag chips, then — if some tags are already hidden — the "+N"
 * chip. Returns `tagCount` when everything fits; otherwise a smaller number,
 * to be rendered and measured again (the "+N" chip changes width as N grows).
 */
export function fitTagCount(itemTops: readonly number[], tagCount: number, maxLines: number): number {
  if (itemTops.length === 0 || tagCount === 0) return tagCount;
  const rows = [...new Set(itemTops)].sort((a, b) => a - b);
  if (rows.length <= maxLines) return tagCount;
  const firstHiddenRow = rows[maxLines];
  const firstOverflow = itemTops.findIndex((top) => top >= firstHiddenRow);
  // Only the "+N" chip wrapped: one more tag has to make room for it.
  if (firstOverflow >= tagCount) return Math.max(0, tagCount - 1);
  // Tags wrapped: keep the ones before. Whether the "+N" chip then fits is
  // found out by the next measurement.
  return firstOverflow;
}
