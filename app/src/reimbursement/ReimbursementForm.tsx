import './reimbursement.css';

import React from 'react';
import { useFieldArray } from 'react-hook-form';

import { describeSubmitError } from './errors';
import { reimbursementApi } from './reimbursementApi';
import {
  CATEGORY_OPTIONS,
  DEPARTMENT_OPTIONS,
  type ReimbursementFormValues,
} from './types';
import {
  useReimbursementForm,
  type UseReimbursementFormOptions,
} from './useReimbursementForm';

export interface ReimbursementFormProps {
  /** 依赖注入：测试可传入内存存储、可控网络与假送审器。 */
  deps?: UseReimbursementFormOptions;
}

const ErrorText: React.FC<{ testId: string; message?: string }> = ({
  testId,
  message,
}) => {
  if (!message) {
    return null;
  }
  return (
    <p className="rf-error" data-testid={testId} role="alert">
      {message}
    </p>
  );
};

export const ReimbursementForm: React.FC<ReimbursementFormProps> = ({
  deps,
}) => {
  const controller = useReimbursementForm(deps);
  const { form, retryState, storageMode, restoreInfo, result } = controller;
  const { register, handleSubmit, formState } = form;
  const { errors, isSubmitting } = formState;
  const { fields, append, remove } = useFieldArray({
    control: form.control,
    name: 'items',
  });

  const [quotaFault, setQuotaFault] = React.useState(false);
  const [networkDown, setNetworkDown] = React.useState(false);

  const onValid = React.useCallback(
    (values: ReimbursementFormValues) => {
      void controller.runSubmission(values);
    },
    [controller],
  );

  const handleRetryClick = (): void => {
    void handleSubmit(onValid)();
  };

  const toggleNetwork = (): void => {
    const nextDown = !networkDown;
    setNetworkDown(nextDown);
    controller.network.setOnline(!nextDown);
    reimbursementApi.setNetworkDown(nextDown);
  };

  const toggleQuotaFault = (): void => {
    const next = !quotaFault;
    setQuotaFault(next);
    controller.storage.setQuotaFault(next);
    if (next) {
      // 立刻触发一次保存，让降级提示马上出现。
      controller.draftStore.save(form.getValues());
    }
  };

  const resetDemo = (): void => {
    reimbursementApi.reset();
    setNetworkDown(false);
    setQuotaFault(false);
    controller.network.reset();
    controller.storage.setQuotaFault(false);
    controller.discardDraft();
  };

  const autoRetrying =
    retryState.phase === 'retrying' || retryState.phase === 'waiting-online';
  const terminalFailure =
    retryState.phase === 'paused' || retryState.phase === 'failed';

  return (
    <div className="rf-page">
      <main className="rf-shell">
        <header className="rf-header">
          <div>
            <h1>费用报销单</h1>
            <p className="rf-subtitle">
              草稿自动保存在本机，关闭浏览器也能接着填；断网恢复后自动续审。
            </p>
          </div>
          <span
            className={`rf-pill rf-pill--${retryState.phase}`}
            data-testid="phase-pill"
          >
            {retryState.phase === 'idle' && '待填写'}
            {retryState.phase === 'submitting' &&
              (isSubmitting ? '送审中…' : '提交中')}
            {retryState.phase === 'retrying' && '自动重试中'}
            {retryState.phase === 'waiting-online' && '等待网络恢复'}
            {retryState.phase === 'succeeded' && '送审通过'}
            {retryState.phase === 'paused' && '重试已停止'}
            {retryState.phase === 'failed' && '送审失败'}
          </span>
        </header>

        {restoreInfo && restoreInfo.kind === 'restored' && (
          <div
            className="rf-banner rf-banner--info"
            data-testid="draft-restored"
          >
            <strong>已恢复上次未完成的草稿</strong>
            <span>
              保存于{' '}
              {restoreInfo.savedAt
                ? new Date(restoreInfo.savedAt).toLocaleString('zh-CN')
                : '不久前'}
              ，草稿超过 24 小时会自动失效。
            </span>
            {typeof restoreInfo.expiredRemoved === 'number' &&
              restoreInfo.expiredRemoved > 0 && (
                <span>
                  同时清理了 {restoreInfo.expiredRemoved} 条过期草稿。
                </span>
              )}
          </div>
        )}

        {restoreInfo && restoreInfo.kind === 'cleaned' && (
          <div
            className="rf-banner rf-banner--info"
            data-testid="draft-cleaned"
          >
            <strong>已自动清理过期 / 损坏的旧草稿</strong>
            <span>
              过期 {restoreInfo.expiredRemoved ?? 0} 条，损坏{' '}
              {restoreInfo.corruptRemoved ?? 0} 条，不会再盖住新填写的内容。
            </span>
          </div>
        )}

        {storageMode === 'memory-fallback' && (
          <div
            className="rf-banner rf-banner--warning"
            data-testid="storage-quota-warning"
            role="status"
          >
            <strong>浏览器本地存储配额已满或不可用</strong>
            <span>
              草稿暂存在当前页面内存中，填写和送审都不受影响；
              请尽量在关闭页面前完成送审。
            </span>
          </div>
        )}

        {autoRetrying && (
          <div
            className="rf-banner rf-banner--retry"
            data-testid="retry-status"
            role="status"
          >
            {retryState.phase === 'waiting-online' ? (
              <>
                <strong>网络信号中断，内容已保留</strong>
                <span>
                  信号恢复后会自动继续送审（已尝试 {retryState.attempts}/
                  {retryState.maxAttempts} 次）， 离线等待不消耗重试次数。
                </span>
              </>
            ) : (
              <>
                <strong>送审未成功，正在自动重试</strong>
                <span>
                  第 {retryState.attempts}/{retryState.maxAttempts} 次尝试后
                  退避重试，达到上限将停止并等待你手动处理。
                </span>
              </>
            )}
          </div>
        )}

        {terminalFailure && (
          <div
            className="rf-banner rf-banner--error"
            data-testid="submit-error"
            role="alert"
          >
            <strong>
              {retryState.phase === 'paused'
                ? `自动重试已达 ${retryState.maxAttempts} 次上限，已停止`
                : '送审失败'}
            </strong>
            <span>{describeSubmitError(retryState.lastError)}</span>
            <div className="rf-banner-actions">
              <button
                type="button"
                className="rf-btn rf-btn--primary"
                data-testid="retry-submit"
                onClick={handleRetryClick}
              >
                重新送审
              </button>
            </div>
          </div>
        )}

        {result && (
          <div
            className="rf-banner rf-banner--success"
            data-testid="submit-success"
            role="status"
          >
            <strong>送审通过，草稿已删除</strong>
            <span>
              报销单号：
              <code data-testid="application-id">{result.applicationId}</code>
              ，提交时间 {new Date(result.submittedAt).toLocaleString('zh-CN')}
            </span>
          </div>
        )}

        <form
          className="rf-form"
          data-testid="reimbursement-form"
          noValidate
          onSubmit={handleSubmit(onValid)}
        >
          <section className="rf-grid">
            <div className="rf-field">
              <label htmlFor="rf-applicant">
                申请人 <em>*</em>
              </label>
              <input
                id="rf-applicant"
                data-testid="field-applicant"
                autoComplete="name"
                placeholder="请输入姓名"
                {...register('applicant', {
                  required: '请填写申请人姓名',
                  maxLength: {
                    value: 30,
                    message: '申请人姓名不能超过 30 个字',
                  },
                })}
              />
              <ErrorText
                testId="error-applicant"
                message={errors.applicant?.message}
              />
            </div>

            <div className="rf-field">
              <label htmlFor="rf-department">
                所属部门 <em>*</em>
              </label>
              <select
                id="rf-department"
                data-testid="field-department"
                {...register('department', { required: '请选择所属部门' })}
              >
                <option value="" disabled>
                  请选择部门
                </option>
                {DEPARTMENT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              <ErrorText
                testId="error-department"
                message={errors.department?.message}
              />
            </div>

            <div className="rf-field rf-field--full">
              <label htmlFor="rf-reason">
                报销事由 <em>*</em>
              </label>
              <textarea
                id="rf-reason"
                data-testid="field-reason"
                rows={3}
                placeholder="例如：赴上海客户现场实施差旅"
                {...register('reason', {
                  required: '请填写报销事由',
                  minLength: { value: 2, message: '报销事由至少填写 2 个字' },
                })}
              />
              <ErrorText
                testId="error-reason"
                message={errors.reason?.message}
              />
            </div>

            <div className="rf-field">
              <label htmlFor="rf-expenseDate">
                费用发生日期 <em>*</em>
              </label>
              <input
                id="rf-expenseDate"
                data-testid="field-expenseDate"
                type="date"
                {...register('expenseDate', {
                  required: '请选择费用发生日期',
                  validate: (value) => {
                    if (!value) {
                      return true;
                    }
                    const today = new Date();
                    const todayStr = `${today.getFullYear()}-${String(
                      today.getMonth() + 1,
                    ).padStart(
                      2,
                      '0',
                    )}-${String(today.getDate()).padStart(2, '0')}`;
                    return value <= todayStr || '费用日期不能晚于今天';
                  },
                })}
              />
              <ErrorText
                testId="error-expenseDate"
                message={errors.expenseDate?.message}
              />
            </div>

            <div className="rf-field">
              <label htmlFor="rf-bankAccount">
                收款银行卡号 <em>*</em>
              </label>
              <input
                id="rf-bankAccount"
                data-testid="field-bankAccount"
                inputMode="numeric"
                autoComplete="cc-number"
                placeholder="6-19 位数字"
                {...register('bankAccount', {
                  required: '请填写收款银行卡号',
                  pattern: {
                    value: /^\d{6,19}$/,
                    message: '银行卡号应为 6-19 位数字',
                  },
                })}
              />
              <ErrorText
                testId="error-bankAccount"
                message={errors.bankAccount?.message}
              />
            </div>

            <div className="rf-field">
              <label htmlFor="rf-invoiceCount">
                发票张数 <em>*</em>
              </label>
              <input
                id="rf-invoiceCount"
                data-testid="field-invoiceCount"
                inputMode="numeric"
                placeholder="例如：3"
                {...register('invoiceCount', {
                  required: '请填写发票张数',
                  pattern: {
                    value: /^\d{1,3}$/,
                    message: '发票张数应为 1-999 的整数',
                  },
                  validate: (value) =>
                    value === '' || Number(value) >= 1 || '发票张数至少为 1',
                })}
              />
              <ErrorText
                testId="error-invoiceCount"
                message={errors.invoiceCount?.message}
              />
            </div>
          </section>

          <section className="rf-items" data-testid="expense-items">
            <div className="rf-items-head">
              <h2>费用明细</h2>
              <button
                type="button"
                className="rf-btn rf-btn--ghost"
                data-testid="add-item"
                onClick={() =>
                  append({
                    id: `row_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
                    date: '',
                    category: '',
                    amount: '',
                    note: '',
                  })
                }
              >
                + 添加一行明细
              </button>
            </div>

            {fields.map((field, index) => (
              <div
                className="rf-item-row"
                data-testid={`expense-row-${index}`}
                key={field.id}
              >
                <div className="rf-item-grid">
                  <div className="rf-field">
                    <label htmlFor={`rf-item-date-${index}`}>
                      日期 <em>*</em>
                    </label>
                    <input
                      id={`rf-item-date-${index}`}
                      data-testid={`item-date-${index}`}
                      type="date"
                      {...register(`items.${index}.date` as const, {
                        required: '请选择明细日期',
                      })}
                    />
                    <ErrorText
                      testId={`error-item-date-${index}`}
                      message={errors.items?.[index]?.date?.message}
                    />
                  </div>

                  <div className="rf-field">
                    <label htmlFor={`rf-item-category-${index}`}>
                      类别 <em>*</em>
                    </label>
                    <select
                      id={`rf-item-category-${index}`}
                      data-testid={`item-category-${index}`}
                      {...register(`items.${index}.category` as const, {
                        required: '请选择费用类别',
                      })}
                    >
                      <option value="" disabled>
                        选择类别
                      </option>
                      {CATEGORY_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                    <ErrorText
                      testId={`error-item-category-${index}`}
                      message={errors.items?.[index]?.category?.message}
                    />
                  </div>

                  <div className="rf-field">
                    <label htmlFor={`rf-item-amount-${index}`}>
                      金额（元） <em>*</em>
                    </label>
                    <input
                      id={`rf-item-amount-${index}`}
                      data-testid={`item-amount-${index}`}
                      inputMode="decimal"
                      placeholder="0.00"
                      {...register(`items.${index}.amount` as const, {
                        required: '请填写金额',
                        validate: (value) =>
                          value === '' ||
                          (Number.isFinite(Number(value)) &&
                            Number(value) > 0) ||
                          '金额必须是大于 0 的数字',
                      })}
                    />
                    <ErrorText
                      testId={`error-item-amount-${index}`}
                      message={errors.items?.[index]?.amount?.message}
                    />
                  </div>

                  <div className="rf-field rf-field--note">
                    <label htmlFor={`rf-item-note-${index}`}>
                      说明 <em>*</em>
                    </label>
                    <input
                      id={`rf-item-note-${index}`}
                      data-testid={`item-note-${index}`}
                      placeholder="如：高铁票 / 打车"
                      {...register(`items.${index}.note` as const, {
                        required: '请填写费用说明',
                        minLength: { value: 2, message: '说明至少 2 个字' },
                      })}
                    />
                    <ErrorText
                      testId={`error-item-note-${index}`}
                      message={errors.items?.[index]?.note?.message}
                    />
                  </div>

                  <button
                    type="button"
                    className="rf-btn rf-btn--danger rf-item-remove"
                    data-testid={`remove-item-${index}`}
                    aria-label={`删除第 ${index + 1} 行明细`}
                    disabled={fields.length <= 1}
                    onClick={() => remove(index)}
                  >
                    删除
                  </button>
                </div>
              </div>
            ))}
          </section>

          <footer className="rf-actions">
            <button
              type="submit"
              className="rf-btn rf-btn--submit"
              data-testid="submit-button"
              disabled={isSubmitting}
              aria-busy={isSubmitting}
            >
              {isSubmitting
                ? retryState.phase === 'retrying' ||
                  retryState.phase === 'waiting-online'
                  ? '自动重试中…'
                  : '送审中…'
                : '提交送审'}
            </button>
            <button
              type="button"
              className="rf-btn rf-btn--ghost"
              data-testid="discard-draft"
              onClick={controller.discardDraft}
            >
              放弃草稿
            </button>
          </footer>
        </form>

        <details className="rf-debug" data-testid="debug-panel">
          <summary>自动化测试 / 场景模拟工具</summary>
          <div className="rf-debug-body">
            <p>
              这些开关用于复现外勤断网、存储配额耗尽等场景；真实接入时替换
              `reimbursementApi.submit` 即可。调试句柄：
              <code>window.__REIMBURSEMENT__</code>
            </p>
            <div className="rf-debug-actions">
              <button
                type="button"
                className="rf-btn rf-btn--ghost"
                data-testid="debug-network-toggle"
                aria-pressed={networkDown}
                onClick={toggleNetwork}
              >
                {networkDown ? '恢复网络' : '模拟网络中断'}
              </button>
              <button
                type="button"
                className="rf-btn rf-btn--ghost"
                data-testid="debug-quota-toggle"
                aria-pressed={quotaFault}
                onClick={toggleQuotaFault}
              >
                {quotaFault ? '解除配额故障' : '模拟配额已满'}
              </button>
              <button
                type="button"
                className="rf-btn rf-btn--ghost"
                data-testid="debug-reset"
                onClick={resetDemo}
              >
                重置演示数据
              </button>
            </div>
          </div>
        </details>
      </main>
    </div>
  );
};

export default ReimbursementForm;
