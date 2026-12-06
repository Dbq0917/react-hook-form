export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** 测试与无 localStorage 环境使用的内存存储。 */
export class MemoryStorage implements KeyValueStorage {
  private readonly map = new Map<string, string>();

  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  keys(): string[] {
    return [...this.map.keys()];
  }

  clear(): void {
    this.map.clear();
  }
}

/** 识别各浏览器的存储配额 / 访问异常。 */
export function isQuotaExceededError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const candidate = error as {
    name?: string;
    code?: number;
    message?: string;
  };
  if (
    candidate.name === 'QuotaExceededError' ||
    candidate.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    candidate.name === 'W3Exception'
  ) {
    return true;
  }
  // DOMException 旧码：22 = QUOTA_EXCEEDED_ERR；Firefox 1014。
  if (candidate.code === 22 || candidate.code === 1014) {
    return true;
  }
  const message = (candidate.message ?? '').toLowerCase();
  return (
    message.includes('quota') ||
    (message.includes('storage') && message.includes('full')) ||
    message.includes('persistent storage')
  );
}

/** 取得浏览器 localStorage；隐私模式 / 被禁用时返回 null。 */
export function createBrowserLocalStorage(): KeyValueStorage | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      return globalThis.localStorage as unknown as KeyValueStorage;
    }
  } catch {
    // 某些环境访问 localStorage 本身就抛 SecurityError。
  }
  return null;
}

export type StorageMode = 'persistent' | 'memory-fallback';

export interface ResilientStorageOptions {
  /** 主存储，默认浏览器 localStorage；传 null 表示没有持久化介质。 */
  primary?: KeyValueStorage | null;
  /** 配额 / 异常时的兜底存储，默认新建 MemoryStorage。 */
  fallback?: KeyValueStorage;
  onModeChange?: (mode: StorageMode, reason?: unknown) => void;
  /** 调试用：强制主存储写入失败（模拟配额已满）。 */
  quotaFault?: boolean;
}

/**
 * 写穿 + 内存兜底的存储适配器：
 * - 主存储写入成功就正常持久化；
 * - 配额用完 / 安全策略拒绝时，写入落到内存，表单填写与送审完全不被卡住；
 * - 某次写入恢复成功后，自动回到持久化模式并清掉内存覆盖。
 * 所有方法都不会向调用方抛异常。
 */
export class ResilientStorage implements KeyValueStorage {
  private readonly primary: KeyValueStorage | null;
  private readonly fallback: KeyValueStorage;
  private readonly onModeChange?: (mode: StorageMode, reason?: unknown) => void;
  private mode: StorageMode;
  /** 仅存在于内存兜底中的 key（主存储里可能是旧值）。 */
  private readonly memoryOnlyKeys = new Set<string>();
  private quotaFault: boolean;

  constructor(options: ResilientStorageOptions = {}) {
    this.primary =
      options.primary === undefined
        ? createBrowserLocalStorage()
        : options.primary;
    this.fallback = options.fallback ?? new MemoryStorage();
    this.onModeChange = options.onModeChange;
    this.quotaFault = options.quotaFault ?? false;
    this.mode = this.primary ? 'persistent' : 'memory-fallback';
  }

  getMode(): StorageMode {
    return this.mode;
  }

  setQuotaFault(enabled: boolean): void {
    this.quotaFault = enabled;
  }

  /** 测试 / 调试：查看当前仅存于内存的 key。 */
  getMemoryOnlyKeys(): string[] {
    return [...this.memoryOnlyKeys];
  }

  getItem(key: string): string | null {
    if (this.memoryOnlyKeys.has(key)) {
      const memoryValue = this.fallback.getItem(key);
      if (memoryValue !== null) {
        return memoryValue;
      }
    }
    try {
      const primaryValue = this.primary?.getItem(key) ?? null;
      if (primaryValue !== null) {
        return primaryValue;
      }
    } catch {
      // 主存储读取异常时继续尝试兜底。
    }
    return this.fallback.getItem(key);
  }

  setItem(key: string, value: string): void {
    if (this.quotaFault && this.primary) {
      this.writeToFallback(
        key,
        value,
        new DOMExceptionLike(
          'The quota has been exceeded.',
          'QuotaExceededError',
        ),
      );
      return;
    }
    try {
      this.primary?.setItem(key, value);
      if (this.memoryOnlyKeys.delete(key)) {
        this.fallback.removeItem(key);
      }
      if (this.mode !== 'persistent') {
        this.setMode('persistent');
      }
    } catch (error) {
      this.writeToFallback(key, value, error);
    }
  }

  removeItem(key: string): void {
    this.memoryOnlyKeys.delete(key);
    try {
      this.fallback.removeItem(key);
    } catch {
      // 兜底存储不应失败。
    }
    try {
      this.primary?.removeItem(key);
    } catch {
      // 删除失败不影响业务（条目 TTL 也会让它自然过期）。
    }
  }

  private writeToFallback(key: string, value: string, reason: unknown): void {
    try {
      this.fallback.setItem(key, value);
    } catch {
      // 连内存存储都失败（几乎不可能）时也不抛出，保证 UI 不卡死。
    }
    this.memoryOnlyKeys.add(key);
    if (this.mode !== 'memory-fallback') {
      this.setMode('memory-fallback', reason);
    }
  }

  private setMode(mode: StorageMode, reason?: unknown): void {
    this.mode = mode;
    try {
      this.onModeChange?.(mode, reason);
    } catch {
      // 回调异常不能影响存储行为。
    }
  }
}

/** 供调试模拟配额错误使用的最小 DOMException 形状。 */
class DOMExceptionLike extends Error {
  constructor(
    message: string,
    readonly name: string,
  ) {
    super(message);
  }
}
