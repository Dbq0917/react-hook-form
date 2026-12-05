/**
 * Durable, cross-tab submission guard.
 *
 * The guard makes sure that one business identity (payload fingerprint)
 * is executed at most once as a *successful* order:
 *
 * - Repeated triggers inside the same JS realm (double click, duplicate
 *   submit events) share a single in-flight promise.
 * - A persisted record in `localStorage` survives page reloads and is
 *   shared between tabs of the same origin. A successful record short
 *   circuits every later submit and replays the stored order.
 * - The Web Locks API serializes concurrent submits for the same
 *   fingerprint across tabs; storage events coordinate runtimes without
 *   Web Locks.
 * - An explicit producer failure records `failed`; the next submit runs
 *   the producer again with a fresh request id.
 * - A stale `pending` record left by a crashed/closed page is taken over
 *   and its request id is reused so a backend idempotency key can replay
 *   safely.
 */

export type GuardStatus = 'pending' | 'succeeded' | 'failed';

export type SerializedError = {
  name: string;
  message: string;
  status?: number;
};

export type GuardRecord<TOrder> = {
  fingerprint: string;
  status: GuardStatus;
  requestId: string;
  attempts: number;
  createdAt: number;
  updatedAt: number;
  order?: TOrder;
  error?: SerializedError;
};

export type SubmitOutcome<TOrder> =
  | { kind: 'created'; order: TOrder; attempt: number }
  | { kind: 'duplicate'; order: TOrder; recordedAt: number };

export type SubmitProducerContext = {
  requestId: string;
  attempt: number;
};

export type SubmitProducer<TOrder> = (
  context: SubmitProducerContext,
) => Promise<TOrder>;

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  keys?(): string[];
}

export interface StorageEventBus {
  subscribe(listener: (storageKey: string) => void): () => void;
}

export interface LockManagerLike {
  request<T>(name: string, callback: () => Promise<T> | T): Promise<T>;
}

export type SubmitGuardOptions<TOrder> = {
  storage?: KeyValueStorage | null;
  events?: StorageEventBus | null;
  locks?: LockManagerLike | null;
  storageKey?: string;
  /** A pending record younger than this is considered live when no lock is available. */
  freshPendingMs?: number;
  /** How long a lock-less runtime waits for another tab to settle. */
  waitSettlementMs?: number;
  now?: () => number;
  createRequestId?: () => string;
};

export const DEFAULT_GUARD_STORAGE_KEY = 'feedback.checkout.submissions.v1';

export const createLocalStorageAdapter = (): KeyValueStorage | null => {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return null;
    }
    const storage = window.localStorage;
    return {
      getItem: (key) => storage.getItem(key),
      setItem: (key, value) => storage.setItem(key, value),
      removeItem: (key) => storage.removeItem(key),
      keys: () => {
        const keys: string[] = [];
        for (let index = 0; index < storage.length; index += 1) {
          const key = storage.key(index);
          if (key) {
            keys.push(key);
          }
        }
        return keys;
      },
    };
  } catch {
    return null;
  }
};

export const createStorageEventBus = (): StorageEventBus | null => {
  try {
    if (
      typeof window === 'undefined' ||
      typeof window.addEventListener !== 'function'
    ) {
      return null;
    }
    return {
      subscribe: (listener) => {
        const handler = (event: StorageEvent) => {
          if (event.key) {
            listener(event.key);
          }
        };
        window.addEventListener('storage', handler);
        return () => window.removeEventListener('storage', handler);
      },
    };
  } catch {
    return null;
  }
};

export const createWebLocks = (): LockManagerLike | null => {
  try {
    if (
      typeof navigator === 'undefined' ||
      !('locks' in navigator) ||
      !navigator.locks
    ) {
      return null;
    }
    return navigator.locks as unknown as LockManagerLike;
  } catch {
    return null;
  }
};

export const createRequestId = (): string => {
  const cryptoApi = globalThis.crypto as Crypto | undefined;
  if (cryptoApi?.randomUUID) {
    return cryptoApi.randomUUID();
  }
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
};

const serializeError = (error: unknown): SerializedError => {
  if (error instanceof Error) {
    const withStatus = error as Error & { status?: number };
    return {
      name: error.name,
      message: error.message,
      ...(typeof withStatus.status === 'number'
        ? { status: withStatus.status }
        : {}),
    };
  }
  return { name: 'UnknownError', message: String(error) };
};

export class SubmitGuard<TOrder> {
  private readonly storage: KeyValueStorage | null;
  private readonly events: StorageEventBus | null;
  private readonly locks: LockManagerLike | null;
  private readonly storageKey: string;
  private readonly freshPendingMs: number;
  private readonly waitSettlementMs: number;
  private readonly now: () => number;
  private readonly createRequestIdFn: () => string;

  private readonly inflight = new Map<string, Promise<SubmitOutcome<TOrder>>>();

  constructor(options: SubmitGuardOptions<TOrder> = {}) {
    this.storage =
      options.storage === undefined
        ? createLocalStorageAdapter()
        : options.storage;
    this.events =
      options.events === undefined ? createStorageEventBus() : options.events;
    this.locks = options.locks === undefined ? createWebLocks() : options.locks;
    this.storageKey = options.storageKey ?? DEFAULT_GUARD_STORAGE_KEY;
    this.freshPendingMs = options.freshPendingMs ?? 15_000;
    this.waitSettlementMs = options.waitSettlementMs ?? 10_000;
    this.now = options.now ?? (() => Date.now());
    this.createRequestIdFn = options.createRequestId ?? createRequestId;
  }

  private recordStorageKey(fingerprint: string): string {
    return `${this.storageKey}:${fingerprint}`;
  }

  getRecord(fingerprint: string): GuardRecord<TOrder> | null {
    return this.readRecord(fingerprint);
  }

  private readRecord(fingerprint: string): GuardRecord<TOrder> | null {
    if (!this.storage) {
      return null;
    }
    const raw = this.storage.getItem(this.recordStorageKey(fingerprint));
    if (!raw) {
      return null;
    }
    try {
      return JSON.parse(raw) as GuardRecord<TOrder>;
    } catch {
      return null;
    }
  }

  private writeRecord(record: GuardRecord<TOrder>): void {
    if (!this.storage) {
      return;
    }
    try {
      this.storage.setItem(
        this.recordStorageKey(record.fingerprint),
        JSON.stringify(record),
      );
    } catch {
      // Storage may be unavailable or full; the in-memory coalescing still
      // protects the current realm, so submission can proceed.
    }
  }

  forget(fingerprint: string): void {
    this.storage?.removeItem(this.recordStorageKey(fingerprint));
  }

  forgetAll(): void {
    if (!this.storage?.keys) {
      return;
    }
    const prefix = `${this.storageKey}:`;
    for (const key of this.storage.keys()) {
      if (key.startsWith(prefix)) {
        this.storage.removeItem(key);
      }
    }
  }

  /**
   * Submit the producer for a business fingerprint. Concurrent callers
   * with the same fingerprint in this realm join the same execution.
   */
  submit(
    fingerprint: string,
    producer: SubmitProducer<TOrder>,
  ): Promise<SubmitOutcome<TOrder>> {
    const inflightPromise = this.inflight.get(fingerprint);
    if (inflightPromise) {
      return inflightPromise;
    }

    const promise = this.runWithCrossTabLock(fingerprint, producer).finally(
      () => {
        if (this.inflight.get(fingerprint) === promise) {
          this.inflight.delete(fingerprint);
        }
      },
    );
    this.inflight.set(fingerprint, promise);

    return promise;
  }

  private runWithCrossTabLock(
    fingerprint: string,
    producer: SubmitProducer<TOrder>,
  ): Promise<SubmitOutcome<TOrder>> {
    if (this.locks) {
      const lockName = `${this.storageKey}:lock:${fingerprint}`;
      return this.locks.request(lockName, () =>
        this.execute(fingerprint, producer, { lockProtected: true }),
      );
    }

    return this.execute(fingerprint, producer, { lockProtected: false });
  }

  private isFreshPending(record: GuardRecord<TOrder>): boolean {
    return this.now() - record.updatedAt < this.freshPendingMs;
  }

  private waitForSettlement(
    fingerprint: string,
  ): Promise<SubmitOutcome<TOrder> | null> {
    return new Promise((resolve) => {
      let settled = false;
      let unsubscribe: (() => void) | undefined;
      const timer = globalThis.setTimeout(() => {
        finish(null);
      }, this.waitSettlementMs);

      const finish = (outcome: SubmitOutcome<TOrder> | null) => {
        if (settled) {
          return;
        }
        settled = true;
        globalThis.clearTimeout(timer);
        unsubscribe?.();
        resolve(outcome);
      };

      const check = () => {
        const record = this.readRecord(fingerprint);
        if (record?.status === 'succeeded' && record.order) {
          finish({
            kind: 'duplicate',
            order: record.order,
            recordedAt: record.updatedAt,
          });
        } else if (record?.status === 'failed') {
          finish(null);
        }
      };

      unsubscribe = this.events?.subscribe((storageKey) => {
        if (storageKey === this.recordStorageKey(fingerprint)) {
          check();
        }
      });

      check();
    });
  }

  private async execute(
    fingerprint: string,
    producer: SubmitProducer<TOrder>,
    options: { lockProtected: boolean },
  ): Promise<SubmitOutcome<TOrder>> {
    const initial = this.readRecord(fingerprint);

    if (initial?.status === 'succeeded' && initial.order) {
      return {
        kind: 'duplicate',
        order: initial.order,
        recordedAt: initial.updatedAt,
      };
    }

    let record = initial;

    if (
      record?.status === 'pending' &&
      !options.lockProtected &&
      this.isFreshPending(record)
    ) {
      const settledOutcome = await this.waitForSettlement(fingerprint);
      if (settledOutcome) {
        return settledOutcome;
      }
      record = this.readRecord(fingerprint);
      if (record?.status === 'succeeded' && record.order) {
        return {
          kind: 'duplicate',
          order: record.order,
          recordedAt: record.updatedAt,
        };
      }
    }

    const now = this.now();
    // A pending record we are taking over (crashed/closed page or a
    // lock-less timeout) is an ambiguous attempt: replay its request id
    // so an idempotent backend can return the original order. An explicit
    // `failed` record starts a brand new attempt with a new request id.
    const reuseRequestId =
      record?.status === 'pending' && Boolean(record.requestId);
    const attempt = (record?.attempts ?? 0) + 1;
    const requestId =
      reuseRequestId && record ? record.requestId : this.createRequestIdFn();

    const pendingRecord: GuardRecord<TOrder> = {
      fingerprint,
      status: 'pending',
      requestId,
      attempts: attempt,
      createdAt: record?.createdAt ?? now,
      updatedAt: now,
    };
    this.writeRecord(pendingRecord);

    try {
      const order = await producer({ requestId, attempt });
      const succeededRecord: GuardRecord<TOrder> = {
        ...pendingRecord,
        status: 'succeeded',
        order,
        updatedAt: this.now(),
      };
      this.writeRecord(succeededRecord);
      return { kind: 'created', order, attempt };
    } catch (error) {
      const failedRecord: GuardRecord<TOrder> = {
        ...pendingRecord,
        status: 'failed',
        error: serializeError(error),
        updatedAt: this.now(),
      };
      this.writeRecord(failedRecord);
      throw error;
    }
  }
}

export const createSubmitGuard = <TOrder>(
  options?: SubmitGuardOptions<TOrder>,
): SubmitGuard<TOrder> => new SubmitGuard<TOrder>(options);
