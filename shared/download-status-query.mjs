export function needsDownloadStatusScan(kind, payload) {
  if (kind === 'download-selection') return payload?.all === true || payload?.ids?.length > 64;
  if (!['list-works', 'catalogue-choices', 'catalogue-position', 'resolve-selection'].includes(kind)) return false;
  const filter = payload?.filter;
  return filter?.content === 'partial' || ['complete', 'missing'].includes(filter?.downloaded);
}
