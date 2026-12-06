import type { KeyValueStorage } from './storage';
import {
  DRAFT_ACTIVE_KEY,
  DRAFT_STORAGE_KEY,
  DRAFT_TTL_MS,
  normalizeFormValues,
  type ReimbursementFormValues,
} from './types';

export interface DraftEntry<TValues = ReimbursementFormValues> {
  version: 1;
  id: string;
  values: TValues;
  /** 首次保存时间。 */
  createdAt: number;
  /** 最后一次保存时间（滑动 TTL 的起点）。 */
  savedAt: number;
  /** 过期时间 = savedAt + TTL。 */
  expiresAt: number;
}

interface DraftEnvelope<TValues> {
  version: 1;
  entries: Array<DraftEntry<TValues>>;
}

export interface DraftLoadResult<TValues = ReimbursementFormValues> {
  /** 应当恢复的有效草稿；没有则为 null（表单保持空白）。 */
  entry: DraftEntry<TValues> | null;
  restored: boolean;
  /** 本次加载清掉的过期条目数。 */
  expiredRemoved: number;
  /** 本次加载清掉的损坏 / 半写条目数。 */
  corruptRemoved: number;
  /** 清扫后写回存储是否成功（配额场景可能为 false，但不影响本次恢复）。 */
  persistedSweep: boolean;
}

export interface DraftStoreOptions {
  storage: KeyValueStorage;
  storageKey?: string;
  activeKey?: string;
  ttlMs?: number;
  now?: () => number;
  idFactory?: () => string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** 校验从存储读出的条目结构，半写 / 旧格式 / 被截断的 JSON 一律视为损坏。 */
function isValidDraftEntry(value: unknown): value is DraftEntry {
  if (!isRecord(value)) {
    return false;
  }
  return (
    value.version === 1 &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.createdAt === 'number' &&
    Number.isFinite(value.createdAt) &&
    typeof value.savedAt === 'number' &&
    Number.isFinite(value.savedAt) &&
    typeof value.expiresAt === 'number' &&
    Number.isFinite(value.expiresAt) &&
    isRecord(value.values)
  );
}

export class DraftStore<TValues = ReimbursementFormValues> {
  private readonly storage: KeyValueStorage;
  private readonly storageKey: string;
  private readonly activeKey: string;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly idFactory: () => string;

  constructor(options: DraftStoreOptions) {
    this.storage = options.storage;
    this.storageKey = options.storageKey ?? DRAFT_STORAGE_KEY;
    this.activeKey = options.activeKey ?? DRAFT_ACTIVE_KEY;
    this.ttlMs = options.ttlMs ?? DRAFT_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.idFactory =
      options.idFactory ??
      (() =>
        `draft_${this.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`);
  }

  /**
   * 启动 / 重开浏览器时调用：
   * 1. 解析草稿信封，损坏内容直接丢弃；
   * 2. 过期条目（超过 24 小时）全部清扫并尽力写回；
   * 3. 只返回当前活跃且未过期的最新条目，旧草稿不可能盖住新表单。
   */
  load(): DraftLoadResult<TValues> {
    const now = this.now();
    const raw = this.safeGet(this.storageKey);
    const rawEnvelope = this.readRawEnvelope(raw);
    const sourceEntries: unknown[] = rawEnvelope?.entries ?? [];

    const valid: Array<DraftEntry<TValues>> = [];
    let expiredRemoved = 0;
    let corruptRemoved = 0;

    for (const rawEntry of sourceEntries) {
      if (!isValidDraftEntry(rawEntry)) {
        corruptRemoved += 1;
        continue;
      }
      if (rawEntry.expiresAt <= now || rawEntry.savedAt + this.ttlMs <= now) {
        expiredRemoved += 1;
        continue;
      }
      valid.push(this.normalizeEntry(rawEntry));
    }

    const needsSweep = expiredRemoved + corruptRemoved > 0;
    let persistedSweep = true;
    if (needsSweep) {
      persistedSweep = this.writeEnvelope({ version: 1, entries: valid });
    }

    const activeId = this.safeGet(this.activeKey);
    let active: DraftEntry<TValues> | undefined = activeId
      ? valid.find((entry) => entry.id === activeId)
      : undefined;

    if (!active && valid.length > 0) {
      // 活跃指针丢失 / 指向已清扫条目时，恢复最新的有效草稿而不是旧条目。
      active = [...valid].sort((a, b) => b.savedAt - a.savedAt)[0];
      this.safeSet(this.activeKey, active.id);
    }

    if (!active) {
      return {
        entry: null,
        restored: false,
        expiredRemoved,
        corruptRemoved,
        persistedSweep,
      };
    }

    return {
      entry: active,
      restored: true,
      expiredRemoved,
      corruptRemoved,
      persistedSweep,
    };
  }

  /** 保存（更新当前活跃条目，或新建一条）；滑动刷新 24h 存活期。 */
  save(values: TValues): DraftEntry<TValues> {
    const now = this.now();
    const envelope = this.readEnvelope();
    // 写入前顺带剔除已过期条目，保证旧数据不会被重新写回。
    const entries = envelope.entries.filter(
      (entry) => isValidDraftEntry(entry) && entry.expiresAt > now,
    );

    const activeId = this.safeGet(this.activeKey);
    let entry = activeId
      ? (entries.find((item) => item.id === activeId) as
          | DraftEntry<TValues>
          | undefined)
      : undefined;

    if (!entry) {
      entry = {
        version: 1,
        id: this.idFactory(),
        values,
        createdAt: now,
        savedAt: now,
        expiresAt: now + this.ttlMs,
      };
      entries.push(entry);
    } else {
      entry.values = values;
      entry.savedAt = now;
      entry.expiresAt = now + this.ttlMs;
    }

    this.writeEnvelope({ version: 1, entries });
    this.safeSet(this.activeKey, entry.id);
    return entry;
  }

  /**
   * 送审通过后才允许调用：删除草稿条目与活跃指针。
   * 送审失败 / 校验不通过时绝不能调用。
   */
  discard(entryId?: string): void {
    const targetId = entryId ?? this.safeGet(this.activeKey);
    const envelope = this.readEnvelope();
    if (envelope) {
      const remaining = envelope.entries.filter(
        (entry) => entry.id !== targetId && entry.expiresAt > this.now(),
      );
      this.writeEnvelope({ version: 1, entries: remaining });
    }
    if (targetId) {
      const activeId = this.safeGet(this.activeKey);
      if (activeId === targetId || !activeId) {
        this.safeRemove(this.activeKey);
      }
    }
  }

  /** 清空全部草稿（调试 / 显式“放弃草稿”使用）。 */
  clear(): void {
    this.safeRemove(this.storageKey);
    this.safeRemove(this.activeKey);
  }

  /** 当前存储中的全部有效条目（测试 / 调试用）。 */
  listActiveEntries(): Array<DraftEntry<TValues>> {
    const now = this.now();
    return this.readEnvelope()
      .entries.filter(
        (entry) => isValidDraftEntry(entry) && entry.expiresAt > now,
      )
      .map((entry) => entry as DraftEntry<TValues>);
  }

  private readEnvelope(): DraftEnvelope<TValues> {
    const rawEnvelope = this.readRawEnvelope(this.safeGet(this.storageKey));
    if (!rawEnvelope) {
      return { version: 1, entries: [] };
    }
    return {
      version: 1,
      entries: rawEnvelope.entries
        .filter((entry): entry is DraftEntry => isValidDraftEntry(entry))
        .map((entry) => this.normalizeEntry(entry)),
    };
  }

  private readRawEnvelope(
    raw: string | null,
  ): { version: 1; entries: unknown[] } | null {
    if (!raw) {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        !isRecord(parsed) ||
        parsed.version !== 1 ||
        !Array.isArray(parsed.entries)
      ) {
        return null;
      }
      return { version: 1, entries: parsed.entries };
    } catch {
      // 写一半的 JSON / 被外部截断的内容：整体当作无草稿。
      return null;
    }
  }

  /** 把表单值过一遍归一化，防止旧结构 / 缺字段在恢复时炸掉页面。 */
  private normalizeEntry(entry: DraftEntry): DraftEntry<TValues> {
    return {
      ...entry,
      values: normalizeFormValues(
        entry.values as unknown as Parameters<typeof normalizeFormValues>[0],
      ) as unknown as TValues,
    };
  }

  private writeEnvelope(envelope: DraftEnvelope<TValues>): boolean {
    try {
      this.storage.setItem(this.storageKey, JSON.stringify(envelope));
      return true;
    } catch {
      // 配额等异常由 ResilientStorage 兜底；原生 storage 直连时这里也不能抛。
      return false;
    }
  }

  private safeGet(key: string): string | null {
    try {
      return this.storage.getItem(key);
    } catch {
      return null;
    }
  }

  private safeSet(key: string, value: string): void {
    try {
      this.storage.setItem(key, value);
    } catch {
      // 忽略：草稿保存失败不允许影响填写与送审。
    }
  }

  private safeRemove(key: string): void {
    try {
      this.storage.removeItem(key);
    } catch {
      // 忽略。
    }
  }
}
