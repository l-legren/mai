export const MAX_MEMORIES_PER_USER = 50;
export const MAX_MEMORIES_PER_DAY = 5;

export type MemoryEntry = { key: string; createdAt: Date };

export type MemoryQuotaVerdict = 'ok' | 'duplicate' | 'daily_limit' | 'total_limit';

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function checkMemoryQuota(
  existing: MemoryEntry[],
  key: string,
  now: Date
): MemoryQuotaVerdict {
  if (existing.some((entry) => entry.key === key)) return 'duplicate';
  if (existing.length >= MAX_MEMORIES_PER_USER) return 'total_limit';

  const today = utcDay(now);
  const savedToday = existing.filter((entry) => utcDay(entry.createdAt) === today).length;
  if (savedToday >= MAX_MEMORIES_PER_DAY) return 'daily_limit';

  return 'ok';
}
