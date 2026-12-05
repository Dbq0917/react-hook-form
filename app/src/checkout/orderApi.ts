import { normalizeAmountCents, type CheckoutFormValues } from './fingerprint';

export type Order = {
  id: string;
  fingerprint: string;
  idempotencyKey: string;
  recipientName: string;
  phone: string;
  address: string;
  amountCents: number;
  createdAt: number;
};

export type CreateOrderInput = CheckoutFormValues & {
  fingerprint: string;
  idempotencyKey: string;
};

export class OrderApiError extends Error {
  readonly status: number;
  readonly explicit: boolean;

  constructor(message: string, status = 500, explicit = true) {
    super(message);
    this.name = 'OrderApiError';
    this.status = status;
    this.explicit = explicit;
  }
}

type FailureRule = {
  remaining: number;
  message: string;
  status: number;
};

const delay = (ms: number) =>
  new Promise<void>((resolve) => {
    globalThis.setTimeout(resolve, ms);
  });

const createOrderId = (): string => {
  const suffix = Math.random().toString(36).slice(2, 8).toUpperCase();
  const timestamp = Date.now().toString(36).toUpperCase();
  return `ORD-${timestamp}-${suffix}`;
};

/**
 * In-memory order backend used by the automation app. Every call is
 * recorded so tests (and the debug panel) can verify how many real
 * requests were issued. Failure injection models an explicit server
 * rejection: the client must retry and the request must run again.
 */
export class MockOrderApi {
  readonly calls: CreateOrderInput[] = [];
  readonly orders: Order[] = [];

  private failureRule: FailureRule | null = null;
  private delayMs: number;

  constructor(options: { delayMs?: number } = {}) {
    this.delayMs = options.delayMs ?? 450;
  }

  setDelay(delayMs: number): void {
    this.delayMs = delayMs;
  }

  setFailNext(
    count = 1,
    message = '服务端处理订单失败，请稍后重试（模拟明确失败）',
    status = 500,
  ): void {
    this.failureRule = { remaining: Math.max(1, count), message, status };
  }

  reset(): void {
    this.calls.length = 0;
    this.orders.length = 0;
    this.failureRule = null;
  }

  async createOrder(input: CreateOrderInput): Promise<Order> {
    this.calls.push(input);
    await delay(this.delayMs);

    if (this.failureRule && this.failureRule.remaining > 0) {
      const rule = this.failureRule;
      rule.remaining -= 1;
      if (rule.remaining <= 0) {
        this.failureRule = null;
      }
      throw new OrderApiError(rule.message, rule.status, true);
    }

    const order: Order = {
      id: createOrderId(),
      fingerprint: input.fingerprint,
      idempotencyKey: input.idempotencyKey,
      recipientName: input.recipientName,
      phone: input.phone,
      address: input.address,
      amountCents: normalizeAmountCents(input.amount),
      createdAt: Date.now(),
    };
    this.orders.push(order);
    return order;
  }
}

export const orderApi = new MockOrderApi();

declare global {
  interface Window {
    __CHECKOUT_ORDER_API__?: MockOrderApi;
  }
}

if (typeof window !== 'undefined') {
  window.__CHECKOUT_ORDER_API__ = orderApi;
}
