import type { ReimbursementSubmitError } from './errors';
import { createNetworkError } from './errors';
import type { ReimbursementFormValues, SubmittedReimbursement } from './types';

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

interface QueuedFailure {
  error: ReimbursementSubmitError;
  times: number;
}

/**
 * 内存模拟的报销送审后端：
 * - 记录每次请求（测试 / 调试可断言调用次数与载荷）；
 * - setNetworkDown 模拟外勤断网（请求以 network 错误失败）；
 * - failNext 注入若干次指定失败（5xx 可重试 / 4xx 业务拒绝不可重试）；
 * - 成功返回报销单号。
 * 生产接入时把 submit 替换为真实 fetch 即可，重试 / 草稿逻辑无需改动。
 */
export class ReimbursementApi {
  readonly calls: ReimbursementFormValues[] = [];
  private networkDown = false;
  private delayMs = 0;
  private readonly failureQueue: QueuedFailure[] = [];
  private sequence = 0;

  setNetworkDown(down: boolean): void {
    this.networkDown = down;
  }

  isNetworkDown(): boolean {
    return this.networkDown;
  }

  setDelay(ms: number): void {
    this.delayMs = Math.max(0, ms);
  }

  /** 让接下来的 times 次请求以指定错误失败，之后恢复正常。 */
  failNext(error: ReimbursementSubmitError, times = 1): void {
    this.failureQueue.push({ error, times });
  }

  reset(): void {
    this.calls.length = 0;
    this.networkDown = false;
    this.delayMs = 0;
    this.failureQueue.length = 0;
    this.sequence = 0;
  }

  async submit(
    values: ReimbursementFormValues,
  ): Promise<SubmittedReimbursement> {
    // 存一份深拷贝，避免调用方后续修改表单影响请求记录。
    this.calls.push(
      JSON.parse(JSON.stringify(values)) as ReimbursementFormValues,
    );
    if (this.delayMs > 0) {
      await wait(this.delayMs);
    }
    if (this.networkDown) {
      throw createNetworkError(new TypeError('Failed to fetch'));
    }
    const queued = this.failureQueue[0];
    if (queued) {
      queued.times -= 1;
      if (queued.times <= 0) {
        this.failureQueue.shift();
      }
      throw queued.error;
    }
    this.sequence += 1;
    const stamp = Date.now().toString(36).toUpperCase();
    const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
    return {
      applicationId: `BX${stamp}${String(this.sequence).padStart(3, '0')}${rand}`,
      submittedAt: Date.now(),
      values: JSON.parse(JSON.stringify(values)) as ReimbursementFormValues,
    };
  }
}

/** 页面默认使用的单例模拟后端；调试入口挂在 window.__REIMBURSEMENT__.api。 */
export const reimbursementApi = new ReimbursementApi();

export const defaultSubmitter = (
  values: ReimbursementFormValues,
): Promise<SubmittedReimbursement> => reimbursementApi.submit(values);
