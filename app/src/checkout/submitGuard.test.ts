import {
  canonicalCheckoutPayload,
  createCheckoutFingerprint,
  hashString,
  type CheckoutFormValues,
} from './fingerprint';
import {
  createSubmitGuard,
  type KeyValueStorage,
  type LockManagerLike,
  type StorageEventBus,
  type SubmitGuard,
} from './submitGuard';

const SAMPLE: CheckoutFormValues = {
  recipientName: '张伟',
  phone: '13800138000',
  address: '上海市浦东新区张江高科技园区博云路 2 号 5 层',
  amount: 299,
};

const DEFAULT_KEY_PREFIX = 'feedback.checkout.submissions.v1:';

class MemoryStorage implements KeyValueStorage {
  private readonly map = new Map<string, string>();
  readonly listeners = new Set<(key: string) => void>();

  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value);
    this.listeners.forEach((listener) => listener(key));
  }

  removeItem(key: string): void {
    this.map.delete(key);
    this.listeners.forEach((listener) => listener(key));
  }

  keys(): string[] {
    return [...this.map.keys()];
  }
}

const createEventBus = (storage: MemoryStorage): StorageEventBus => ({
  subscribe: (listener) => {
    storage.listeners.add(listener);
    return () => storage.listeners.delete(listener);
  },
});

/** A strict mutual-exclusion lock that mirrors the Web Locks semantics. */
const createTestLock = (): LockManagerLike => {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    request<T>(name: string, callback: () => Promise<T> | T): Promise<T> {
      const run = tail.then(() => callback());
      tail = run.catch(() => undefined);
      return run;
    },
  };
};

const deferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const waitFor = async (
  assertion: () => void,
  timeoutMs = 2_000,
): Promise<void> => {
  const startedAt = Date.now();
  let lastError: unknown;
  while (Date.now() - startedAt < timeoutMs) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => globalThis.setTimeout(resolve, 5));
    }
  }
  throw lastError;
};

const createGuard = <TOrder>(
  storage: MemoryStorage,
  options: { locks?: LockManagerLike | null; now?: () => number } = {},
): SubmitGuard<TOrder> =>
  createSubmitGuard<TOrder>({
    storage,
    events: createEventBus(storage),
    locks: options.locks === undefined ? null : options.locks,
    now: options.now,
    freshPendingMs: 10_000,
    waitSettlementMs: 2_000,
    createRequestId: (() => {
      let counter = 0;
      return () => `req-${(counter += 1)}`;
    })(),
  });

describe('checkout fingerprint', () => {
  it('is stable for the same person, amount and address', () => {
    expect(createCheckoutFingerprint(SAMPLE)).toBe(
      createCheckoutFingerprint({ ...SAMPLE }),
    );
    expect(createCheckoutFingerprint(SAMPLE)).toMatch(/^ck_[0-9a-f]+$/);
  });

  it('normalizes whitespace, phone separators and amount formatting', () => {
    const variant: CheckoutFormValues = {
      recipientName: ' 张 伟 ',
      phone: '138-0013-8000',
      address: ' 上海市 浦东新区 张江高科技园区 博云路  2 号 5 层 ',
      amount: '299.00' as unknown as number,
    };

    expect(canonicalCheckoutPayload(variant)).toBe(
      canonicalCheckoutPayload({
        ...SAMPLE,
      }),
    );
    expect(createCheckoutFingerprint(variant)).toBe(
      createCheckoutFingerprint(SAMPLE),
    );
  });

  it('changes when amount or address changes', () => {
    const base = createCheckoutFingerprint(SAMPLE);

    expect(createCheckoutFingerprint({ ...SAMPLE, amount: 399 })).not.toBe(
      base,
    );
    expect(createCheckoutFingerprint({ ...SAMPLE, amount: 299.5 })).not.toBe(
      base,
    );
    expect(
      createCheckoutFingerprint({
        ...SAMPLE,
        address: '北京市海淀区中关村大街 1 号',
      }),
    ).not.toBe(base);
    expect(
      createCheckoutFingerprint({ ...SAMPLE, recipientName: '李娜' }),
    ).not.toBe(base);
    expect(
      createCheckoutFingerprint({ ...SAMPLE, phone: '13900000000' }),
    ).not.toBe(base);
  });

  it('hashes deterministically', () => {
    expect(hashString('same-input')).toBe(hashString('same-input'));
    expect(hashString('a')).not.toBe(hashString('b'));
  });
});

describe('SubmitGuard', () => {
  it('executes the producer once and persists the successful order', async () => {
    const storage = new MemoryStorage();
    const guard = createGuard<{ id: string }>(storage);
    const fingerprint = createCheckoutFingerprint(SAMPLE);
    const producer = jest.fn(async () => ({ id: 'ORD-1' }));

    const outcome = await guard.submit(fingerprint, producer);

    expect(outcome.kind).toBe('created');
    if (outcome.k === 'created') {
      expect(outcome.order.id).toBe('ORD-1');
      expect(outcome.attempt).toBe(1);
    }
    expect(producer).toHaveBeenCalledTimes(1);
    expect(producer.mock.calls[0][0].requestId).toBe('req-1');

    const record = guard.getRecord(fingerprint);
    expect(record?.status).toBe('succeeded');
    expect(record?.order).toEqual({ id: 'ORD-1' });
  });

  it('recognizes the same order after a reload (new guard over same storage)', async () => {
    const storage = new MemoryStorage();
    const firstGuard = createGuard<{ id: string }>(storage);
    const fingerprint = createCheckoutFingerprint(SAMPLE);

    await firstGuard.submit(fingerprint, async () => ({ id: 'ORD-DURABLE' }));

    const reloadedGuard = createGuard<{ id: string }>(storage);
    const producer = jest.fn(async () => ({ id: 'ORD-SHOULD-NOT-HAPPEN' }));
    const outcome = await reloadedGuard.submit(fingerprint, producer);

    expect(outcome.kind).toBe('duplicate');
    if (outcome.kind === 'duplicate') {
      expect(outcome.order.id).toBe('ORD-DURABLE');
    }
    expect(producer).not.toHaveBeenCalled();
  });

  it('coalesces repeated triggers in the same realm into one execution', async () => {
    const storage = new MemoryStorage();
    const guard = createGuard<{ id: string }>(storage);
    const fingerprint = createCheckoutFingerprint(SAMPLE);
    const gate = deferred<{ id: string }>();
    const producer = jest.fn(() => gate.promise);

    const first = guard.submit(fingerprint, producer);
    const second = guard.submit(fingerprint, producer);

    expect(producer).toHaveBeenCalledTimes(1);

    gate.resolve({ id: 'ORD-RACE' });
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);

    expect(firstOutcome).toBe(secondOutcome);
    expect(firstOutcome.kind).toBe('created');
    expect(producer).toHaveBeenCalledTimes(1);
  });

  it('runs the producer again with a new request id after an explicit failure', async () => {
    const storage = new MemoryStorage();
    const guard = createGuard<{ id: string }>(storage);
    const fingerprint = createCheckoutFingerprint(SAMPLE);
    const failure = new Error('500 server error');
    const producer = jest
      .fn()
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({ id: 'ORD-RETRY' });

    await expect(guard.submit(fingerprint, producer)).rejects.toThrow(
      '500 server error',
    );
    expect(guard.getRecord(fingerprint)?.status).toBe('failed');
    expect(producer).toHaveBeenNthCalledWith(1, {
      requestId: 'req-1',
      attempt: 1,
    });

    const outcome = await guard.submit(fingerprint, producer);

    expect(outcome.kind).toBe('created');
    if (outcome.kind === 'created') {
      expect(outcome.order.id).toBe('ORD-RETRY');
      expect(outcome.attempt).toBe(2);
    }
    expect(producer).toHaveBeenCalledTimes(2);
    expect(producer).toHaveBeenNthCalledWith(2, {
      requestId: 'req-2',
      attempt: 2,
    });

    const repeatProducer = jest.fn(async () => ({ id: 'ORD-DUP' }));
    const repeat = await guard.submit(fingerprint, repeatProducer);
    expect(repeat.kind).toBe('duplicate');
    expect(repeatProducer).not.toHaveBeenCalled();
  });

  it('deduplicates concurrent submissions across tabs through a shared lock', async () => {
    const storage = new MemoryStorage();
    const lock = createTestLock();
    const guardA = createGuard<{ id: string }>(storage, { locks: lock });
    const guardB = createGuard<{ id: string }>(storage, { locks: lock });
    const fingerprint = createCheckoutFingerprint(SAMPLE);

    const gate = deferred<{ id: string }>();
    const producerA = jest.fn(() => gate.promise);
    const producerB = jest.fn(async () => ({ id: 'ORD-B' }));

    const promiseA = guardA.submit(fingerprint, producerA);
    await waitFor(() => expect(producerA).toHaveBeenCalledTimes(1));
    const promiseB = guardB.submit(fingerprint, producerB);

    expect(producerA).toHaveBeenCalledTimes(1);
    expect(producerB).not.toHaveBeenCalled();

    gate.resolve({ id: 'ORD-A' });
    const [outcomeA, outcomeB] = await Promise.all([promiseA, promiseB]);

    expect(outcomeA.kind).toBe('created');
    expect(outcomeB.kind).toBe('duplicate');
    if (outcomeB.kind === 'duplicate') {
      expect(outcomeB.order.id).toBe('ORD-A');
    }
    expect(producerB).not.toHaveBeenCalled();
    expect(storage.keys()).toHaveLength(1);
  });

  it('coordinates lock-less tabs via storage events and replays the settled order', async () => {
    const storage = new MemoryStorage();
    const guardA = createGuard<{ id: string }>(storage);
    const guardB = createGuard<{ id: string }>(storage);
    const fingerprint = createCheckoutFingerprint(SAMPLE);

    const gate = deferred<{ id: string }>();
    const producerA = jest.fn(() => gate.promise);
    const producerB = jest.fn(async () => ({ id: 'ORD-B' }));

    const promiseA = guardA.submit(fingerprint, producerA);
    await waitFor(() => expect(producerA).toHaveBeenCalledTimes(1));

    const promiseB = guardB.submit(fingerprint, producerB);
    await Promise.resolve();

    gate.resolve({ id: 'ORD-EVENT' });
    const [outcomeA, outcomeB] = await Promise.all([promiseA, promiseB]);

    expect(outcomeA.kind).toBe('created');
    expect(outcomeB.kind).toBe('duplicate');
    if (outcomeB.kind === 'duplicate') {
      expect(outcomeB.order.id).toBe('ORD-EVENT');
    }
    expect(producerB).not.toHaveBeenCalled();
  });

  it('takes over a stale pending record and reuses its request id', async () => {
    const storage = new MemoryStorage();
    const fingerprint = createCheckoutFingerprint(SAMPLE);
    const oldTimestamp = 1_000_000;
    storage.setItem(
      `${DEFAULT_KEY_PREFIX}${fingerprint}`,
      JSON.stringify({
        fingerprint,
        status: 'pending',
        requestId: 'req-crashed-tab',
        attempts: 1,
        createdAt: oldTimestamp,
        updatedAt: oldTimestamp,
      }),
    );

    const now = jest.fn(() => oldTimestamp + 60_000);
    const guard = createGuard<{ id: string }>(storage, { now });
    const producer = jest.fn(async () => ({ id: 'ORD-TAKEOVER' }));

    const outcome = await guard.submit(fingerprint, producer);

    expect(outcome.kind).toBe('created');
    expect(producer).toHaveBeenCalledWith({
      requestId: 'req-crashed-tab',
      attempt: 2,
    });
  });

  it('keeps different fingerprints independent', async () => {
    const storage = new MemoryStorage();
    const guard = createGuard<{ id: string }>(storage);
    const first = createCheckoutFingerprint(SAMPLE);
    const second = createCheckoutFingerprint({ ...SAMPLE, amount: 399 });

    await guard.submit(first, async () => ({ id: 'ORD-299' }));
    const outcome = await guard.submit(second, async () => ({ id: 'ORD-399' }));

    expect(outcome.kind).toBe('created');
    if (outcome.kind === 'created') {
      expect(outcome.order.id).toBe('ORD-399');
    }
    expect(storage.keys()).toHaveLength(2);
  });

  it('forgetAll removes every checkout record', async () => {
    const storage = new MemoryStorage();
    const guard = createGuard<{ id: string }>(storage);
    await guard.submit(createCheckoutFingerprint(SAMPLE), async () => ({
      id: 'A',
    }));
    await guard.submit(
      createCheckoutFingerprint({
        ...SAMPLE,
        address: '另一个地址，北京市海淀区',
      }),
      async () => ({ id: 'B' }),
    );

    expect(storage.keys()).toHaveLength(2);
    guard.forgetAll();
    expect(storage.keys()).toHaveLength(0);
  });
});
