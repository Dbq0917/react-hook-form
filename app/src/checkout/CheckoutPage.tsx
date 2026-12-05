import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';

import {
  createCheckoutFingerprint,
  formatAmount,
  normalizeAmountCents,
  type CheckoutFormValues,
} from './fingerprint';
import { orderApi, type Order } from './orderApi';
import {
  createSubmitGuard,
  type SubmitGuard,
  type SubmitOutcome,
} from './submitGuard';

import './checkout.css';

declare global {
  interface Window {
    __CHECKOUT_GUARD__?: SubmitGuard<Order>;
  }
}

const DEFAULT_VALUES: CheckoutFormValues = {
  recipientName: '',
  phone: '',
  address: '',
  amount: 299,
};

const PhonePattern = /^1[3-9]\d{9}$/;

const CheckIcon = () => (
  <svg
    className="ck-status-icon"
    viewBox="0 0 20 20"
    width="18"
    height="18"
    aria-hidden="true"
    focusable="false"
  >
    <path
      d="M4 10.5l4 4 8-9"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const WarningIcon = () => (
  <svg
    className="ck-status-icon"
    viewBox="0 0 20 20"
    width="18"
    height="18"
    aria-hidden="true"
    focusable="false"
  >
    <path
      d="M10 2.5l8 14h-16l8-14z"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinejoin="round"
    />
    <path
      d="M10 8v4"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
    />
    <circle cx="10" cy="14.6" r="1.15" fill="currentColor" />
  </svg>
);

const ErrorIcon = () => (
  <svg
    className="ck-status-icon"
    viewBox="0 0 20 20"
    width="18"
    height="18"
    aria-hidden="true"
    focusable="false"
  >
    <circle
      cx="10"
      cy="10"
      r="8"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
    />
    <path
      d="M7 7l6 6M13 7l-6 6"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
    />
  </svg>
);

const CheckoutPage: React.FC = () => {
  const guardRef = useRef<SubmitGuard<Order> | null>(null);
  if (guardRef.current === null) {
    guardRef.current = createSubmitGuard<Order>();
  }
  const guard = guardRef.current;

  const {
    register,
    handleSubmit,
    reset,
    watch,
    formState: { errors, isSubmitting },
  } = useForm<CheckoutFormValues>({
    defaultValues: DEFAULT_VALUES,
  });

  const [outcome, setOutcome] = useState<SubmitOutcome<Order> | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [failNextChecked, setFailNextChecked] = useState(false);
  const [callCount, setCallCount] = useState(0);

  const watchedValues = watch();
  const liveFingerprint = useMemo(
    () => createCheckoutFingerprint(watchedValues),
    [watchedValues],
  );
  const liveAmountCents = normalizeAmountCents(watchedValues.amount);

  useEffect(() => {
    window.__CHECKOUT_GUARD__ = guard;
    const timer = globalThis.setInterval(() => {
      setCallCount(orderApi.calls.length);
    }, 250);
    return () => globalThis.clearInterval(timer);
  }, [guard]);

  const handleValidSubmit = async (values: CheckoutFormValues) => {
    const fingerprint = createCheckoutFingerprint(values);
    setSubmitError(null);

    try {
      const result = await guard.submit(fingerprint, ({ requestId }) =>
        orderApi.createOrder({
          ...values,
          fingerprint,
          idempotencyKey: requestId,
        }),
      );
      setOutcome(result);
    } catch (error) {
      setOutcome(null);
      setFailNextChecked(false);
      setSubmitError(
        error instanceof Error ? error.message : '提交失败，请稍后重试',
      );
    }
  };

  const handleNewOrder = () => {
    reset(DEFAULT_VALUES);
    setOutcome(null);
    setSubmitError(null);
  };

  const handleFailNextChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const checked = event.target.checked;
    setFailNextChecked(checked);
    if (checked) {
      orderApi.setFailNext(1);
    }
  };

  const handleClearGuardRecords = () => {
    guard.forgetAll();
    orderApi.reset();
    setCallCount(0);
    setOutcome(null);
    setSubmitError(null);
  };

  const order = outcome?.order;

  return (
    <div className="ck-page">
      <div className="ck-shell">
        <header className="ck-header">
          <h1>结算页</h1>
          <p>
            确认金额与收货信息后提交订单，重复点击、多标签页或刷新重提都不会重复下单
          </p>
        </header>

        {submitError ? (
          <div
            className="ck-status ck-status-error"
            data-testid="checkout-submit-error"
            role="alert"
          >
            <div className="ck-status-title">
              <ErrorIcon />
              服务端明确失败，订单未创建
            </div>
            <div>{submitError}</div>
            <div>请检查后重新点击提交，本次会真实地再次发起请求。</div>
          </div>
        ) : null}

        {outcome?.kind === 'created' && order ? (
          <div
            className="ck-status ck-status-success"
            data-testid="checkout-success"
            role="status"
          >
            <div className="ck-status-title">
              <CheckIcon />
              订单提交成功
            </div>
            <p>订单已创建并扣款，请勿重复支付。</p>
            <ul className="ck-order-meta">
              <li>
                <span className="ck-meta-key">订单号：</span>
                <span className="ck-order-id" data-testid="order-id">
                  {order.id}
                </span>
              </li>
              <li>
                <span className="ck-meta-key">金额：</span>
                <span data-testid="order-amount">
                  {formatAmount(order.amountCents)}
                </span>
              </li>
              <li>
                <span className="ck-meta-key">收货人：</span>
                <span>{order.recipientName}</span>
                <span>{order.phone}</span>
              </li>
              <li>
                <span className="ck-meta-key">收货地址：</span>
                <span>{order.address}</span>
              </li>
            </ul>
            <button
              type="button"
              className="ck-secondary-button"
              data-testid="new-order"
              onClick={handleNewOrder}
            >
              再填一单（修改金额或地址后即为新订单）
            </button>
          </div>
        ) : null}

        {outcome?.kind === 'duplicate' && order ? (
          <div
            className="ck-status ck-status-duplicate"
            data-testid="duplicate-notice"
            role="status"
          >
            <div className="ck-status-title">
              <WarningIcon />
              重复提交已拦截
            </div>
            <p>
              检测到相同金额与收货信息的订单已经提交成功，本次没有重复创建订单或重复扣款。
            </p>
            <ul className="ck-order-meta">
              <li>
                <span className="ck-meta-key">原订单号：</span>
                <span className="ck-order-id" data-testid="duplicate-order-id">
                  {order.id}
                </span>
              </li>
              <li>
                <span className="ck-meta-key">金额：</span>
                <span>{formatAmount(order.amountCents)}</span>
              </li>
              <li>
                <span className="ck-meta-key">收货人：</span>
                <span>
                  {order.recipientName} {order.phone}
                </span>
              </li>
              <li>
                <span className="ck-meta-key">收货地址：</span>
                <span>{order.address}</span>
              </li>
            </ul>
            <button
              type="button"
              className="ck-secondary-button"
              data-testid="new-order"
              onClick={handleNewOrder}
            >
              填写新的一单
            </button>
          </div>
        ) : null}

        <div className="ck-card">
          <div className="ck-summary">
            <span className="ck-summary-label">
              本单金额（可修改，修改后视为新订单）
            </span>
            <span className="ck-summary-amount" data-testid="summary-amount">
              {formatAmount(liveAmountCents)}
            </span>
          </div>

          <form
            noValidate
            data-checkout-form
            onSubmit={handleSubmit(handleValidSubmit)}
          >
            <div className="ck-field">
              <label className="ck-label" htmlFor="ck-recipient-name">
                收货人姓名<span className="ck-required">*</span>
              </label>
              <input
                id="ck-recipient-name"
                className="ck-input"
                data-testid="ck-recipientName"
                type="text"
                autoComplete="name"
                placeholder="请输入收货人姓名"
                aria-invalid={Boolean(errors.recipientName)}
                {...register('recipientName', {
                  required: { value: true, message: '请填写收货人姓名' },
                  minLength: {
                    value: 2,
                    message: '收货人姓名至少需要 2 个字符',
                  },
                  maxLength: {
                    value: 30,
                    message: '收货人姓名不能超过 30 个字符',
                  },
                })}
              />
              {errors.recipientName ? (
                <p
                  className="ck-error"
                  data-testid="error-recipientName"
                  role="alert"
                >
                  {errors.recipientName.message}
                </p>
              ) : null}
            </div>

            <div className="ck-field">
              <label className="ck-label" htmlFor="ck-phone">
                手机号<span className="ck-required">*</span>
              </label>
              <input
                id="ck-phone"
                className="ck-input"
                data-testid="ck-phone"
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                placeholder="请输入 11 位手机号"
                aria-invalid={Boolean(errors.phone)}
                {...register('phone', {
                  required: { value: true, message: '请填写手机号' },
                  pattern: {
                    value: PhonePattern,
                    message: '请输入正确的 11 位手机号',
                  },
                })}
              />
              {errors.phone ? (
                <p className="ck-error" data-testid="error-phone" role="alert">
                  {errors.phone.message}
                </p>
              ) : null}
            </div>

            <div className="ck-field">
              <label className="ck-label" htmlFor="ck-address">
                收货地址<span className="ck-required">*</span>
              </label>
              <textarea
                id="ck-address"
                className="ck-input"
                data-testid="ck-address"
                rows={3}
                autoComplete="street-address"
                placeholder="请输入详细收货地址（省 / 市 / 区 / 街道门牌）"
                aria-invalid={Boolean(errors.address)}
                {...register('address', {
                  required: { value: true, message: '请填写收货地址' },
                  minLength: { value: 5, message: '收货地址至少需要 5 个字符' },
                  maxLength: {
                    value: 120,
                    message: '收货地址不能超过 120 个字符',
                  },
                })}
              />
              {errors.address ? (
                <p
                  className="ck-error"
                  data-testid="error-address"
                  role="alert"
                >
                  {errors.address.message}
                </p>
              ) : null}
            </div>

            <div className="ck-field">
              <label className="ck-label" htmlFor="ck-amount">
                订单金额（元）<span className="ck-required">*</span>
              </label>
              <div className="ck-input-wrap">
                <span className="ck-input-prefix">¥</span>
                <input
                  id="ck-amount"
                  className="ck-input ck-input-prefixed"
                  data-testid="ck-amount"
                  type="number"
                  min={1}
                  step="0.01"
                  aria-invalid={Boolean(errors.amount)}
                  {...register('amount', {
                    valueAsNumber: true,
                    required: { value: true, message: '请填写订单金额' },
                    min: { value: 1, message: '订单金额必须不小于 1 元' },
                    validate: (value) =>
                      (typeof value === 'number' &&
                        Number.isFinite(value) &&
                        value > 0) ||
                      '订单金额必须是大于 0 的数字',
                  })}
                />
              </div>
              {errors.amount ? (
                <p className="ck-error" data-testid="error-amount" role="alert">
                  {errors.amount.message}
                </p>
              ) : null}
            </div>

            <button
              type="submit"
              className="ck-submit"
              data-testid="checkout-submit"
              disabled={isSubmitting}
              aria-busy={isSubmitting}
            >
              {isSubmitting ? '提交中，请稍候…' : '提交订单并支付'}
            </button>
            <p className="ck-hint">
              同一人、同一金额与收货信息的送出只算一次；失败后重新提交会再次真实请求。
            </p>
          </form>
        </div>

        <details className="ck-devtools" data-testid="checkout-devtools">
          <summary>自动化测试 / 调试工具</summary>
          <div className="ck-devtools-body">
            <div className="ck-devtools-row">
              <label>
                <input
                  type="checkbox"
                  data-testid="fail-next-checkbox"
                  checked={failNextChecked}
                  onChange={handleFailNextChange}
                />
                模拟服务端明确失败（下一次提交返回 500）
              </label>
            </div>
            <div className="ck-devtools-row">
              <button
                type="button"
                data-testid="clear-guard-records"
                onClick={handleClearGuardRecords}
              >
                清除本机去重记录与请求计数
              </button>
              <span>
                本页实际请求数：
                <strong data-testid="api-calls">{callCount}</strong>
              </span>
            </div>
            <div className="ck-devtools-row">
              <span>当前表单指纹：</span>
              <span className="ck-fingerprint" data-testid="fingerprint">
                {liveFingerprint}
              </span>
            </div>
          </div>
        </details>
      </div>
    </div>
  );
};

export default CheckoutPage;
