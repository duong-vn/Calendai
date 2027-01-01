export function normalizeCalendarEventSummary(summary: unknown, fallback?: string): string {
  return (typeof summary === 'string' && summary.trim()) || fallback?.trim() || '(Không có tiêu đề)';
}
