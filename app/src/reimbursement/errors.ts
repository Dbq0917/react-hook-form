export type SubmitErrorKind =
  | 'network'
  | 'timeout'
  | 'server'
  | 'rate-limit'
  | 'business'
  | 'unknown';

export interface ReimbursementSubmitErrorInit {
  status?: number;
  retryable?: boolean;
  cause?: unknown;
}

/** 送审过程中可识别的错误；retryable 决定自动重试层是否接管。 */
export class ReimbursementSubmitError extends Error {
  readonly kind: SubmitErrorKind;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(
    kind: SubmitErrorKind,
    message: string,
    init: ReimbursementSubmitErrorInit = {},
  ) {
    super(message, { cause: init.cause } as ErrorOptions);
    this.name = 'ReimbursementSubmitError';
    this.kind = kind;
    if (init.status !== undefined) {
      this.status = init.status;
    }
    this.retryable =
      init.retryable ??
      (kind === 'network' ||
        kind === 'timeout' ||
        kind === 'server' ||
        kind === 'rate-limit');
  }
}

export function createNetworkError(cause?: unknown): ReimbursementSubmitError {
  return new ReimbursementSubmitError(
    'network',
    '网络连接中断，送审请求没有到达服务器',
    { retryable: true, cause },
  );
}

export function createTimeoutError(cause?: unknown): ReimbursementSubmitError {
  return new ReimbursementSubmitError(
    'timeout',
    '请求超时，服务器可能仍在处理',
    { retryable: true, cause },
  );
}

/**
 * 判断一次失败是否值得自动重试。
 * 显式标记 retryable=false 的业务拒绝（如 4xx 校验失败）立即停下；
 * 其余网络类 / 5xx / 429 交给带上限的重试调度器。
 */
export function isRetryableError(error: unknown): boolean {
  if (error instanceof ReimbursementSubmitError) {
    return error.retryable;
  }
  if (error && typeof error === 'object') {
    const candidate = error as {
      name?: string;
      message?: string;
      retryable?: boolean;
      status?: number;
    };
    if (candidate.retryable === false) {
      return false;
    }
    if (candidate.name === 'NetworkError' || candidate.name === 'AbortError') {
      return true;
    }
    if (
      candidate.name === 'TypeError' &&
      /failed to fetch|networkerror|load failed|network request failed/i.test(
        candidate.message ?? '',
      )
    ) {
      return true;
    }
    if (
      typeof candidate.status === 'number' &&
      (candidate.status === 429 || candidate.status >= 500)
    ) {
      return true;
    }
  }
  // 未知错误也按瞬时故障处理，但重试次数有硬上限，不会无限循环。
  return true;
}

/** 给用户看的中文错误说明，永不抛异常。 */
export function describeSubmitError(error: unknown): string {
  if (error instanceof ReimbursementSubmitError) {
    switch (error.kind) {
      case 'network':
        return '当前网络不可用，已暂时保留你填写的全部内容；信号恢复后会自动继续送审。';
      case 'timeout':
        return '送审超时，已保留填写内容，稍后会自动重试。';
      case 'rate-limit':
        return '服务器繁忙，已保留填写内容，正在稍后自动重试。';
      case 'server':
        return `服务器暂时异常（${error.status ?? 500}），已保留填写内容，正在自动重试。`;
      case 'business':
        return (
          error.message || '服务器拒绝了本次送审，请检查表单内容后重新提交。'
        );
      default:
        return error.message || '送审失败，填写内容已保留，请稍后重试。';
    }
  }
  if (error instanceof Error && error.message) {
    return `送审失败：${error.message}。填写内容已保留。`;
  }
  return '送审失败，填写内容已保留，请稍后重试。';
}
