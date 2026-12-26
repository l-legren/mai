import {
  MAX_MEMORIES_PER_DAY,
  MAX_MEMORIES_PER_USER,
  checkMemoryQuota,
  type MemoryEntry,
} from './quota.ts';

const NOW = new Date('2026-12-22T15:00:00.000Z');

function entries(count: number, createdAt: Date, prefix = 'k'): MemoryEntry[] {
  return Array.from({ length: count }, (_, i) => ({ key: `${prefix}${i}`, createdAt }));
}

describe('checkMemoryQuota', () => {
  it('allows a new memory when nothing is stored yet', () => {
    expect(checkMemoryQuota([], 'new', NOW)).toBe('ok');
  });

  it('treats an already stored key as a duplicate even when both limits are hit', () => {
    const full = entries(MAX_MEMORIES_PER_USER, NOW);

    expect(checkMemoryQuota(full, 'k3', NOW)).toBe('duplicate');
  });

  it('blocks the write that would exceed the daily cap', () => {
    const today = entries(MAX_MEMORIES_PER_DAY, NOW);

    expect(checkMemoryQuota(today, 'new', NOW)).toBe('daily_limit');
    expect(checkMemoryQuota(today.slice(1), 'new', NOW)).toBe('ok');
  });

  it('does not count memories saved on earlier UTC days toward the daily cap', () => {
    const yesterday = entries(MAX_MEMORIES_PER_DAY, new Date('2026-12-21T23:59:59.000Z'));

    expect(checkMemoryQuota(yesterday, 'new', NOW)).toBe('ok');
  });

  it('blocks once the user holds the maximum number of memories', () => {
    const old = entries(MAX_MEMORIES_PER_USER, new Date('2026-01-01T00:00:00.000Z'));

    expect(checkMemoryQuota(old, 'new', NOW)).toBe('total_limit');
    expect(checkMemoryQuota(old.slice(1), 'new', NOW)).toBe('ok');
  });
});
