import { describe, expect, it, vi } from 'vitest';

import {
  isQuotaExceededError,
  type KeyValueStorage,
  MemoryStorage,
  ResilientStorage,
} from './storage';

class ThrowingStorage implements KeyValueStorage {
  readonly map = new Map<string, string>();
  failSet = false;
  setCalls = 0;

  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }

  setItem(key: string, value: string): void {
    this.setCalls += 1;
    if (this.failSet) {
      const error = new Error('Quota exceeded');
      error.name = 'QuotaExceededError';
      throw error;
    }
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }
}

describe('storage quota resilience', () => {
  it('recognises quota errors across browser shapes', () => {
    const dom = new DOMException(
      'The quota has been exceeded.',
      'QuotaExceededError',
    );
    expect(isQuotaExceededError(dom)).toBe(true);

    const codeError = new Error('storage full') as Error & { code: number };
    codeError.code = 22;
    expect(isQuotaExceededError(codeError)).toBe(true);

    expect(isQuotaExceededError(new Error('boom'))).toBe(false);
    expect(isQuotaExceededError(null)).toBe(false);
  });

  it('falls back to memory when the primary storage quota is exhausted and never throws', () => {
    const primary = new ThrowingStorage();
    primary.failSet = true;
    const onModeChange = vi.fn();
    const storage = new ResilientStorage({ primary, onModeChange });

    expect(() => storage.setItem('draft', '{"hello":1}')).not.toThrow();
    expect(storage.getMode()).toBe('memory-fallback');
    expect(onModeChange).toHaveBeenCalledWith(
      'memory-fallback',
      expect.any(Error),
    );
    // 内存兜底立即可读，表单数据没有丢。
    expect(storage.getItem('draft')).toBe('{"hello":1}');
    expect(storage.getMemoryOnlyKeys()).toEqual(['draft']);
  });

  it('keeps serving the newest memory value when the primary still holds an old copy', () => {
    const primary = new ThrowingStorage();
    primary.map.set('draft', '{"v":"old"}');
    primary.failSet = true;
    const storage = new ResilientStorage({ primary });

    storage.setItem('draft', '{"v":"new"}');
    expect(storage.getItem('draft')).toBe('{"v":"new"}');
  });

  it('returns to persistent mode once a write succeeds again and clears the memory overlay', () => {
    const primary = new ThrowingStorage();
    primary.failSet = true;
    const storage = new ResilientStorage({ primary });

    storage.setItem('draft', 'one');
    expect(storage.getMode()).toBe('memory-fallback');

    primary.failSet = false;
    storage.setItem('draft', 'two');
    expect(storage.getMode()).toBe('persistent');
    expect(storage.getItem('draft')).toBe('two');
    expect(storage.getMemoryOnlyKeys()).toEqual([]);
    expect(primary.getItem('draft')).toBe('two');
  });

  it('survives a primary storage that throws on every access', () => {
    const broken: KeyValueStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('SecurityError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };
    const storage = new ResilientStorage({ primary: broken });

    expect(() => {
      storage.setItem('k', 'v');
      expect(storage.getItem('k')).toBe('v');
      storage.removeItem('k');
      expect(storage.getItem('k')).toBeNull();
    }).not.toThrow();
    expect(storage.getMode()).toBe('memory-fallback');
  });

  it('works with a plain MemoryStorage primary', () => {
    const memory = new MemoryStorage();
    const storage = new ResilientStorage({ primary: memory });
    storage.setItem('k', 'v');
    expect(storage.getItem('k')).toBe('v');
    storage.removeItem('k');
    expect(storage.getItem('k')).toBeNull();
    expect(storage.getMode()).toBe('persistent');
  });

  it('quota fault switch simulates a full quota even with a healthy primary', () => {
    const primary = new MemoryStorage();
    const storage = new ResilientStorage({ primary });
    storage.setQuotaFault(true);
    storage.setItem('draft', 'x');
    expect(storage.getMode()).toBe('memory-fallback');
    expect(primary.getItem('draft')).toBeNull();
    expect(storage.getItem('draft')).toBe('x');
  });
});
