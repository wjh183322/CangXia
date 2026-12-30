// Existing wire identifiers. Other endpoints may have different accepted
// ranges. Keep caller-specific validation at those boundaries.
export const TOTAL = '__all__';
export function validId(id) {
  return typeof id === 'string' && /^\d{1,30}$/.test(id);
}
export function validCollection(id) {
  return id === TOTAL || validId(id);
}
export function validAuthor(id) {
  return typeof id === 'string' && /^MS4wLjAB[A-Za-z0-9_-]{8,240}$/.test(id);
}
export function validSource(id) {
  return validCollection(id) ||
    (typeof id === 'string' && id.startsWith('author:') && validAuthor(id.slice(7)));
}
