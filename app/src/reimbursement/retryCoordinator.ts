import { isRetryableError } from './errors';
import {
  MAX_AUTO_ATTEMPTS,
  OFFLINE_HEARTBEAT_MS,
  RETRY_BASE_DELAY_MS,
  RETRY_MAX_DELAY_MS,
} from './types';

export type RetryPhase =
  | 'idle'
  | 'submitting'
  | 'retrying'
  | 'waiting-online'
  | 'succeeded'
  | 'paused'
  | 'failed';

export interface RetryState {
  phase: RetryPhase;
  /** 本次显式送审已经发出的尝试次数（含第一次）。 */
  attempts: number;
  maxAttempts: number;
  lastError: unknown;
  /** 下一次自动尝试的预计时间（epoch ms），无则 null。 */
  nextRetryAt: number | null;
  online: boolean;
}

/** 只依赖最小事件接口，浏览器用 window，测试用 EventTarget。 */
export interface NetworkEventSource {
  addEventListener(
    type: 'online' | 'offline' | 'visibilitychange',
    listener: EventListener,
  ): void;
  removeEventListener(
    type: 'online' | 'offline' | 'visibilitychange',
    listener: EventListener,
  ): void;
}

export type SubmitProducer<TValues, TResult> = (
  values: TValues,
  context: { attempt: number },
) => Promise<TResult>;

export interface RetryCoordinatorOptions<TValues, TResult> {
  producer: SubmitProducer<TValues, TResult>;
  /** 单次显式送审的总尝试上限（含首次），默认 5，防止无限重试。 */
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** 离线时的心跳探测间隔；不消耗尝试次数。 */
  offlinePollMs?: number;
  now?: () => number;
  /** 自定义退避时长；默认指数退避并封顶。 */
  backoffDelay?: (failedAttempt: number) => number;
  isOnline?: () => boolean;
  /** 默认使用 window；传 null 表示没有网络事件源。 */
  events?: NetworkEventSource | null;
  onStateChange?: (state: RetryState) => void;
}

const INITIAL_STATE: RetryState = {
  phase: 'idle',
  attempts: 0,
  maxAttempts: MAX_AUTO_ATTEMPTS,
  lastError: null,
  nextRetryAt: null,
  online: true,
};

/**
 * 送审重试状态机：
 * - 用户点送审 → 立即尝试第一次；
 * - 可重试失败 → 指数退避自动重试，总次数受 maxAttempts 硬上限约束；
 * - 离线时不烧尝试次数，等待 online 事件 / 心跳，信号恢复立即重试；
 * - 次数用尽进入 paused，停止一切自动尝试，只接受用户手动重新送审（预算重置）；
 * - 不可重试错误（如业务 4xx）立即 failed，不自动重试；
 * - 成功才 resolve；终态失败 reject，调用方据此保留表单与草稿。
 */
export class RetryCoordinator<TValues, TResult> {
  private readonly producer: SubmitProducer<TValues, TResult>;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly offlinePollMs: number;
  private readonly now: () => number;
  private readonly backoffDelay: (failedAttempt: number) => number;
  private readonly isOnline: () => boolean;
  private readonly events: NetworkEventSource | null;
  private readonly onStateChange?: (state: RetryState) => void;
  private readonly listeners = new Set<(state: RetryState) => void>();

  private state: RetryState;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = false;
  private destroyed = false;
  private currentValues: TValues | null = null;
  private terminalResolve: ((result: TResult) => void) | null = null;
  private terminalReject: ((error: unknown) => void) | null = null;

  private readonly handleOnline = (): void => {
    this.patchState({ online: this.readOnline() });
    this.kick();
  };

  private readonly handleVisibility = (): void => {
    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'hidden'
    ) {
      return;
    }
    this.kick();
  };

  constructor(options: RetryCoordinatorOptions<TValues, TResult>) {
    this.producer = options.producer;
    this.maxAttempts = options.maxAttempts ?? MAX_AUTO_ATTEMPTS;
    this.baseDelayMs = options.baseDelayMs ?? RETRY_BASE_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? RETRY_MAX_DELAY_MS;
    this.offlinePollMs = options.offlinePollMs ?? OFFLINE_HEARTBEAT_MS;
    this.now = options.now ?? (() => Date.now());
    this.backoffDelay =
      options.backoffDelay ??
      ((failedAttempt: number) =>
        Math.min(
          this.baseDelayMs * 2 ** Math.max(0, failedAttempt - 1),
          this.maxDelayMs,
        ));
    this.isOnline =
      options.isOnline ??
      (() =>
        typeof navigator !== 'undefined' &&
        typeof navigator.onLine === 'boolean'
          ? navigator.onLine
          : true);
    this.events =
      options.events === undefined
        ? typeof window !== 'undefined'
          ? (window as unknown as NetworkEventSource)
          : null
        : options.events;
    this.onStateChange = options.onStateChange;
    this.state = {
      ...INITIAL_STATE,
      maxAttempts: this.maxAttempts,
      online: this.readOnline(),
    };
    this.events?.addEventListener('online', this.handleOnline as EventListener);
    this.events?.addEventListener(
      'visibilitychange',
      this.handleVisibility as EventListener,
    );
  }

  getState(): RetryState {
    return this.state;
  }

  subscribe(listener: (state: RetryState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 用户显式送审 / 手动“重新送审”：重置尝试预算并立即执行。 */
  submit(values: TValues): Promise<TResult> {
    if (this.destroyed) {
      return Promise.reject(new Error('RetryCoordinator has been destroyed'));
    }
    this.clearTimer();
    this.currentValues = values;
    this.state = {
      ...this.state,
      phase: 'submitting',
      attempts: 0,
      lastError: null,
      nextRetryAt: null,
      online: this.readOnline(),
    };

    const terminal = new Promise<TResult>((resolve, reject) => {
      this.terminalResolve = resolve;
      this.terminalReject = reject;
    });
    this.emit();
    void this.runAttempt();
    return terminal;
  }

  /** 用最近一次表单值手动重试（预算重置）。 */
  retry(): Promise<TResult> {
    if (this.currentValues === null) {
      return Promise.reject(new Error('没有可重试的送审内容'));
    }
    return this.submit(this.currentValues);
  }

  destroy(): void {
    this.destroyed = true;
    this.clearTimer();
    this.events?.removeEventListener(
      'online',
      this.handleOnline as EventListener,
    );
    this.events?.removeEventListener(
      'visibilitychange',
      this.handleVisibility as EventListener,
    );
    if (this.terminalReject) {
      this.terminalReject(new Error('RetryCoordinator destroyed'));
    }
    this.terminalResolve = null;
    this.terminalReject = null;
    this.listeners.clear();
  }

  private async runAttempt(): Promise<void> {
    if (this.destroyed || this.inFlight || this.currentValues === null) {
      return;
    }
    this.clearTimer();
    this.inFlight = true;
    this.state.attempts += 1;
    this.patchState({
      phase: this.state.attempts === 1 ? 'submitting' : 'retrying',
      nextRetryAt: null,
    });

    try {
      const result = await this.producer(this.currentValues, {
        attempt: this.state.attempts,
      });
      this.inFlight = false;
      this.clearTimer();
      this.patchState({
        phase: 'succeeded',
        lastError: null,
        nextRetryAt: null,
      });
      this.terminalResolve?.(result);
      this.terminalResolve = null;
      this.terminalReject = null;
    } catch (error) {
      this.inFlight = false;
      this.handleAttemptFailure(error);
    }
  }

  private handleAttemptFailure(error: unknown): void {
    if (this.destroyed) {
      return;
    }
    if (!isRetryableError(error)) {
      this.clearTimer();
      this.patchState({ phase: 'failed', lastError: error, nextRetryAt: null });
      this.rejectTerminal(error);
      return;
    }
    if (this.state.attempts >= this.maxAttempts) {
      // 自动重试预算用尽：停止自动尝试，避免“没完没了”。
      this.clearTimer();
      this.patchState({ phase: 'paused', lastError: error, nextRetryAt: null });
      this.rejectTerminal(error);
      return;
    }

    const online = this.readOnline();
    if (!online) {
      // 信号仍断着：挂心跳，不消耗尝试次数；online 事件会立即唤醒。
      this.patchState({
        phase: 'waiting-online',
        lastError: error,
        online: false,
        nextRetryAt: this.now() + this.offlinePollMs,
      });
      this.schedule(this.offlinePollMs);
      return;
    }

    const delay = this.backoffDelay(this.state.attempts);
    this.patchState({
      phase: 'retrying',
      lastError: error,
      online: true,
      nextRetryAt: this.now() + delay,
    });
    this.schedule(delay);
  }

  /** 事件 / 心跳唤醒：条件满足就立刻补一次尝试。 */
  private kick(): void {
    if (this.destroyed || this.inFlight) {
      return;
    }
    const phase = this.state.phase;
    if (
      phase === 'idle' ||
      phase === 'succeeded' ||
      phase === 'failed' ||
      phase === 'paused' ||
      phase === 'submitting'
    ) {
      return;
    }
    if (this.state.attempts >= this.maxAttempts) {
      return;
    }
    if (!this.readOnline()) {
      this.patchState({
        phase: 'waiting-online',
        online: false,
        nextRetryAt: this.now() + this.offlinePollMs,
      });
      this.schedule(this.offlinePollMs);
      return;
    }
    void this.runAttempt();
  }

  private schedule(delayMs: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.kick();
    }, delayMs);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private rejectTerminal(error: unknown): void {
    this.terminalReject?.(error);
    this.terminalResolve = null;
    this.terminalReject = null;
  }

  private readOnline(): boolean {
    try {
      return this.isOnline();
    } catch {
      return true;
    }
  }

  private patchState(patch: Partial<RetryState>): void {
    this.state = { ...this.state, ...patch };
    this.emit();
  }

  private emit(): void {
    this.onStateChange?.(this.state);
    this.listeners.forEach((listener) => {
      try {
        listener(this.state);
      } catch {
        // 订阅者异常不影响状态机。
      }
    });
  }
}

export function createRetryCoordinator<TValues, TResult>(
  options: RetryCoordinatorOptions<TValues, TResult>,
): RetryCoordinator<TValues, TResult> {
  return new RetryCoordinator(options);
}
