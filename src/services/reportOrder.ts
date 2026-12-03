// Prefer the authoritative creation timestamp. A later review/edit must never
// make an old submission appear new. Legacy records may only have submittedAt.
export function reportMillis(value: any): number | null {
  try {
    if (value == null || value === '') return null;
    const seconds = value.seconds ?? value._seconds;
    const time = typeof value.toMillis === 'function' ? value.toMillis()
      : typeof value.toDate === 'function' ? value.toDate().getTime()
      : typeof seconds === 'number' ? seconds * 1000 + (value.nanoseconds ?? value._nanoseconds ?? 0) / 1e6
      : value instanceof Date ? value.getTime()
      : typeof value === 'string' || typeof value === 'number' ? new Date(value).getTime() : NaN;
    return Number.isFinite(time) ? time : null;
  } catch { return null; }
}
export function reportSubmissionMillis(report: { createdAt?: any; submittedAt?: any }): number {
  return reportMillis(report.createdAt) ?? reportMillis(report.submittedAt) ?? 0;
}
export function newestReportFirst(a: { id: string; createdAt?: any; submittedAt?: any }, b: { id: string; createdAt?: any; submittedAt?: any }) {
  const time = reportSubmissionMillis(b) - reportSubmissionMillis(a);
  return time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
