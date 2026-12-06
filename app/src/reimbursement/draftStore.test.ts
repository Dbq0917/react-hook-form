import { beforeEach, describe, expect, it } from 'vitest';

import { type DraftEntry, DraftStore } from './draftStore';
import { MemoryStorage } from './storage';
import {
  createEmptyFormValues,
  DRAFT_ACTIVE_KEY,
  DRAFT_STORAGE_KEY,
  DRAFT_TTL_MS,
  type ReimbursementFormValues,
} from './types';

const T0 = new Date('2026-12-01T08:00:00+08:00').getTime();

function filledValues(label: string): ReimbursementFormValues {
  return {
    ...createEmptyFormValues(),
    applicant: `张三-${label}`,
    department: 'sales',
    reason: `赴上海客户现场实施-${label}`,
    expenseDate: '2026-12-01',
    bankAccount: '6222021234567890123',
    invoiceCount: '3',
    items: [
      {
        id: 'row-1',
        date: '2026-12-01',
        category: 'transport',
        amount: '128.5',
        note: '高铁票',
      },
    ],
  };
}

describe('DraftStore TTL and recovery', () => {
  let storage: MemoryStorage;
  let now: number;
  let store: DraftStore<ReimbursementFormValues>;

  beforeEach(() => {
    storage = new MemoryStorage();
    now = T0;
    store = new DraftStore<ReimbursementFormValues>({
      storage,
      now: () => now,
      idFactory: () => 'draft-fixed',
    });
  });

  it('saves and restores the latest draft after a browser restart (new store over same storage)', () => {
    store.save(filledValues('v1'));

    const reopened = new DraftStore<ReimbursementFormValues>({
      storage,
      now: () => now,
      idFactory: () => 'draft-fixed',
    });
    const loaded = reopened.load();

    expect(loaded.restored).toBe(true);
    expect(loaded.entry?.values.applicant).toBe('张三-v1');
    expect(loaded.entry?.values.items[0].amount).toBe('128.5');
    expect(loaded.entry?.expiresAt).toBe(T0 + DRAFT_TTL_MS);
  });

  it('expires drafts after exactly one day and removes them on load', () => {
    store.save(filledValues('old'));
    now = T0 + DRAFT_TTL_MS;

    const loaded = store.load();
    expect(loaded.entry).toBeNull();
    expect(loaded.restored).toBe(false);
    expect(loaded.expiredRemoved).toBe(1);
    expect(loaded.persistedSweep).toBe(true);

    const envelope = JSON.parse(
      storage.getItem(DRAFT_STORAGE_KEY) as string,
    ) as { entries: DraftEntry[] };
    expect(envelope.entries).toHaveLength(0);
    // 活跃指针也不应再指向可恢复内容。
    expect(storage.getItem(DRAFT_ACTIVE_KEY)).toBe('draft-fixed');
  });

  it('slides the TTL forward on every save so active editing is not killed', () => {
    store.save(filledValues('first'));
    now = T0 + 23 * 60 * 60 * 1000; // 23 小时后继续填写
    store.save(filledValues('second'));

    now = T0 + 46 * 60 * 60 * 1000; // 距首次 46h，距最后保存 23h
    const loaded = store.load();
    expect(loaded.entry?.values.applicant).toBe('张三-second');
    expect(loaded.expiredRemoved).toBe(0);
  });

  it('never lets a month-old voided draft cover a fresh draft', () => {
    const oldSavedAt = T0 - 30 * 24 * 60 * 60 * 1000;
    const freshSavedAt = T0 - 60 * 60 * 1000;
    const oldEntry: DraftEntry = {
      version: 1,
      id: 'draft-last-month',
      values: filledValues('上个月作废'),
      createdAt: oldSavedAt,
      savedAt: oldSavedAt,
      expiresAt: oldSavedAt + DRAFT_TTL_MS,
    };
    const freshEntry: DraftEntry = {
      version: 1,
      id: 'draft-today',
      values: filledValues('今天新填'),
      createdAt: freshSavedAt,
      savedAt: freshSavedAt,
      expiresAt: freshSavedAt + DRAFT_TTL_MS,
    };
    storage.setItem(
      DRAFT_STORAGE_KEY,
      JSON.stringify({ version: 1, entries: [oldEntry, freshEntry] }),
    );
    // 活跃指针仍指向上个月那条“作废草稿”。
    storage.setItem(DRAFT_ACTIVE_KEY, 'draft-last-month');

    const loaded = store.load();

    expect(loaded.entry?.id).toBe('draft-today');
    expect(loaded.entry?.values.applicant).toBe('张三-今天新填');
    expect(loaded.expiredRemoved).toBe(1);
    const envelope = JSON.parse(
      storage.getItem(DRAFT_STORAGE_KEY) as string,
    ) as { entries: DraftEntry[] };
    expect(envelope.entries.map((entry) => entry.id)).toEqual(['draft-today']);
    expect(storage.getItem(DRAFT_ACTIVE_KEY)).toBe('draft-today');
  });

  it('drops a half-written JSON blob and starts clean instead of crashing', () => {
    storage.setItem(DRAFT_STORAGE_KEY, '{"version":1,"entries":[{"id":"x",');
    const loaded = store.load();
    expect(loaded.entry).toBeNull();
    expect(loaded.restored).toBe(false);

    store.save(filledValues('after-corrupt'));
    const reopened = new DraftStore<ReimbursementFormValues>({
      storage,
      now: () => now,
    });
    expect(reopened.load().entry?.values.applicant).toBe('张三-after-corrupt');
  });

  it('prunes malformed entries inside a valid envelope while keeping valid ones', () => {
    const good = store.save(filledValues('good'));
    const raw = JSON.parse(storage.getItem(DRAFT_STORAGE_KEY) as string);
    raw.entries.push({ version: 1 }); // 缺字段的损坏条目
    raw.entries.push({ version: 1, id: 'bad', values: null });
    storage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(raw));

    const loaded = store.load();
    expect(loaded.entry?.id).toBe(good.id);
    expect(loaded.corruptRemoved).toBe(2);
    const envelope = JSON.parse(
      storage.getItem(DRAFT_STORAGE_KEY) as string,
    ) as { entries: Array<{ id: string }> };
    expect(envelope.entries).toHaveLength(1);
    expect(envelope.entries[0].id).toBe(good.id);
  });

  it('discards the draft only when explicitly told (after approval)', () => {
    const entry = store.save(filledValues('to-submit'));
    expect(store.load().entry?.id).toBe(entry.id);

    store.discard();
    expect(store.load().entry).toBeNull();
    expect(storage.getItem(DRAFT_ACTIVE_KEY)).toBeNull();
    const envelope = JSON.parse(
      storage.getItem(DRAFT_STORAGE_KEY) as string,
    ) as { entries: unknown[] };
    expect(envelope.entries).toHaveLength(0);
  });

  it('clear removes every draft key', () => {
    store.save(filledValues('x'));
    store.clear();
    expect(storage.getItem(DRAFT_STORAGE_KEY)).toBeNull();
    expect(storage.getItem(DRAFT_ACTIVE_KEY)).toBeNull();
  });

  it('does not resurrect expired entries when saving a new draft', () => {
    const expired = {
      version: 1 as const,
      id: 'expired',
      values: filledValues('old'),
      createdAt: T0 - 10 * DRAFT_TTL_MS,
      savedAt: T0 - 10 * DRAFT_TTL_MS,
      expiresAt: T0 - 9 * DRAFT_TTL_MS,
    };
    storage.setItem(
      DRAFT_STORAGE_KEY,
      JSON.stringify({ version: 1, entries: [expired] }),
    );
    store.save(filledValues('new'));
    const ids = store.listActiveEntries().map((entry) => entry.id);
    expect(ids).not.toContain('expired');
    expect(ids).toContain('draft-fixed');
  });
});
