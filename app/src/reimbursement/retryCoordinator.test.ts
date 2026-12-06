import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReimbursementSubmitError } from './errors';
import { FakeNetworkController } from './network';
import { RetryCoordinator } from './retryCoordinator';

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

function settle<T>(promise: Promise<T>): Promise<Outcome<T>> {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (error) => ({ ok: false as const, error }),
  );
}

const networkError = () =>
  new ReimbursementSubmitError('network', '网络中断', {
    retryable: true,
    cause: new TypeError('Failed to fetch'),
  });

describe('RetryCoordinator bounded auto-retry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('succeeds on the first attempt without any retry', async () => {
    const producer = vi.fn(async () => 'approved');
    const network = new FakeNetworkController(true);
    const coordinator = new RetryCoordinator<string, string>({
      producer,
      events: network,
      isOnline: () => network.isOnline(),
      baseDelayMs: 1000,
    });

    const outcome = await settle(coordinator.submit('payload'));

    expect(outcome).toEqual({ ok: true, value: 'approved' });
    expect(producer).toHaveBeenCalledTimes(1);
    expect(coordinator.getState().phase).toBe('succeeded');
    expect(coordinator.getState().attempts).toBe(1);
    coordinator.destroy();
  });

  it('retries with exponential backoff after network failures and then succeeds', async () => {
    const producer = vi
      .fn()
      .mockRejectedValueOnce(networkError())
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce('approved');
    const network = new FakeNetworkController(true);
    const coordinator = new RetryCoordinator<string, string>({
      producer,
      events: network,
      isOnline: () => network.isOnline(),
      baseDelayMs: 1000,
      maxAttempts: 5,
    });

    const terminal = settle(coordinator.submit('payload'));
    await vi.advanceTimersByTimeAsync(3_000);
    const outcome = await terminal;

    expect(outcome).toEqual({ ok: true, value: 'approved' });
    expect(producer).toHaveBeenCalledTimes(3);
    expect(producer.mock.calls[1][1].attempt).toBe(2);
    expect(producer.mock.calls[2][1].attempt).toBe(3);
    expect(coordinator.getState().phase).toBe('succeeded');
    coordinator.destroy();
  });

  it('stops automatic retries at the max-attempts cap and enters paused', async () => {
    const producer = vi.fn(async () => {
      throw networkError();
    });
    const network = new FakeNetworkController(true);
    const coordinator = new RetryCoordinator<string, string>({
      producer,
      events: network,
      isOnline: () => network.isOnline(),
      baseDelayMs: 1000,
      maxAttempts: 3,
    });

    const terminal = settle(coordinator.submit('payload'));
    await vi.advanceTimersByTimeAsync(10_000);
    const outcome = await terminal;

    expect(outcome.ok).toBe(false);
    expect(coordinator.getState().phase).toBe('paused');
    expect(coordinator.getState().attempts).toBe(3);
    expect(producer).toHaveBeenCalledTimes(3);

    // 再等很久也不会继续自动重试（别没完没了）。
    await vi.advanceTimersByTimeAsync(60_000);
    expect(producer).toHaveBeenCalledTimes(3);
    expect(coordinator.getState().nextRetryAt).toBeNull();
    coordinator.destroy();
  });

  it('retries immediately when the network comes back while offline', async () => {
    const producer = vi
      .fn()
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce('approved-after-recovery');
    const network = new FakeNetworkController(false);
    const coordinator = new RetryCoordinator<string, string>({
      producer,
      events: network,
      isOnline: () => network.isOnline(),
      baseDelayMs: 1000,
      offlinePollMs: 5_000,
      maxAttempts: 5,
    });

    const terminal = settle(coordinator.submit('payload'));
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getState().phase).toBe('waiting-online');
    expect(producer).toHaveBeenCalledTimes(1);

    // 外勤回到有信号：派发 online 事件，应立即补试，不等心跳 / 退避计时。
    network.setOnline(true);
    await vi.advanceTimersByTimeAsync(0);
    const outcome = await terminal;

    expect(outcome).toEqual({ ok: true, value: 'approved-after-recovery' });
    expect(producer).toHaveBeenCalledTimes(2);
    expect(coordinator.getState().phase).toBe('succeeded');
    coordinator.destroy();
  });

  it('does not burn attempts on offline heartbeats', async () => {
    const producer = vi.fn(async () => {
      throw networkError();
    });
    const network = new FakeNetworkController(false);
    const coordinator = new RetryCoordinator<string, string>({
      producer,
      events: network,
      isOnline: () => network.isOnline(),
      offlinePollMs: 5_000,
      maxAttempts: 5,
    });

    void settle(coordinator.submit('payload'));
    await vi.advanceTimersByTimeAsync(30_000);

    expect(producer).toHaveBeenCalledTimes(1);
    expect(coordinator.getState().phase).toBe('waiting-online');

    network.setOnline(true);
    await vi.advanceTimersByTimeAsync(0);
    // 恢复后第 2 次尝试仍然失败，进入退避链。
    expect(producer).toHaveBeenCalledTimes(2);
    expect(coordinator.getState().phase).toBe('retrying');
    coordinator.destroy();
  });

  it('treats explicit business rejection as terminal without retrying', async () => {
    const businessError = new ReimbursementSubmitError('business', '发票重复', {
      retryable: false,
      status: 422,
    });
    const producer = vi.fn(async () => {
      throw businessError;
    });
    const network = new FakeNetworkController(true);
    const coordinator = new RetryCoordinator<string, string>({
      producer,
      events: network,
      isOnline: () => network.isOnline(),
      baseDelayMs: 1000,
    });

    const terminal = settle(coordinator.submit('payload'));
    await vi.advanceTimersByTimeAsync(0);
    const outcome = await terminal;

    expect(outcome.ok).toBe(false);
    expect((outcome as { error: unknown }).error).toBe(businessError);
    expect(coordinator.getState().phase).toBe('failed');
    expect(producer).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(producer).toHaveBeenCalledTimes(1);
    coordinator.destroy();
  });

  it('resets the attempt budget when the user manually retries after pause', async () => {
    const producer = vi.fn(async (): Promise<string> => {
      throw networkError();
    });
    const network = new FakeNetworkController(true);
    const coordinator = new RetryCoordinator<string, string>({
      producer,
      events: network,
      isOnline: () => network.isOnline(),
      baseDelayMs: 1000,
      maxAttempts: 2,
    });

    const first = settle(coordinator.submit('payload'));
    await vi.advanceTimersByTimeAsync(5_000);
    await first;
    expect(coordinator.getState().phase).toBe('paused');
    expect(producer).toHaveBeenCalledTimes(2);

    producer.mockImplementation(async () => 'approved-manual');
    const second = settle(coordinator.retry());
    await vi.advanceTimersByTimeAsync(0);
    const outcome = await second;

    expect(outcome).toEqual({ ok: true, value: 'approved-manual' });
    expect(producer).toHaveBeenCalledTimes(3);
    expect(coordinator.getState().attempts).toBe(1);
    expect(coordinator.getState().phase).toBe('succeeded');
    coordinator.destroy();
  });

  it('lets an online event cut short a pending backoff timer', async () => {
    const producer = vi
      .fn()
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce('ok');
    const network = new FakeNetworkController(true);
    const coordinator = new RetryCoordinator<string, string>({
      producer,
      events: network,
      isOnline: () => network.isOnline(),
      baseDelayMs: 30_000,
      maxAttempts: 5,
    });

    const terminal = settle(coordinator.submit('payload'));
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getState().phase).toBe('retrying');

    network.emitOnline();
    await vi.advanceTimersByTimeAsync(0);
    const outcome = await terminal;

    expect(outcome).toEqual({ ok: true, value: 'ok' });
    expect(producer).toHaveBeenCalledTimes(2);
    coordinator.destroy();
  });

  it('unsubscribes network events and clears timers on destroy', () => {
    const network = new FakeNetworkController(true);
    const removeSpy = vi.spyOn(network, 'removeEventListener');
    const coordinator = new RetryCoordinator<string, string>({
      producer: vi.fn(async () => {
        throw networkError();
      }),
      events: network,
      isOnline: () => network.isOnline(),
      baseDelayMs: 1000,
    });

    coordinator.destroy();
    expect(removeSpy).toHaveBeenCalledWith('online', expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith(
      'visibilitychange',
      expect.any(Function),
    );
  });
});
