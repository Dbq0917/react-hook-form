import React from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DraftStore } from './draftStore';
import { ReimbursementSubmitError } from './errors';
import { FakeNetworkController } from './network';
import { ReimbursementForm } from './ReimbursementForm';
import { type KeyValueStorage, MemoryStorage } from './storage';
import type { ReimbursementFormValues, SubmittedReimbursement } from './types';

const networkError = () =>
  new ReimbursementSubmitError('network', '网络中断', {
    retryable: true,
    cause: new TypeError('Failed to fetch'),
  });

function successResult(applicationId = 'BXTEST001'): SubmittedReimbursement {
  return {
    applicationId,
    submittedAt: 1_765_000_000_000,
    values: {} as ReimbursementFormValues,
  };
}

function fillValidForm(): void {
  fireEvent.change(screen.getByTestId('field-applicant'), {
    target: { value: '李四' },
  });
  fireEvent.change(screen.getByTestId('field-department'), {
    target: { value: 'engineering' },
  });
  fireEvent.change(screen.getByTestId('field-reason'), {
    target: { value: '赴客户现场实施差旅' },
  });
  fireEvent.change(screen.getByTestId('field-expenseDate'), {
    target: { value: '2026-12-01' },
  });
  fireEvent.change(screen.getByTestId('field-bankAccount'), {
    target: { value: '6222021234567890' },
  });
  fireEvent.change(screen.getByTestId('field-invoiceCount'), {
    target: { value: '2' },
  });
  fireEvent.change(screen.getByTestId('item-date-0'), {
    target: { value: '2026-12-01' },
  });
  fireEvent.change(screen.getByTestId('item-category-0'), {
    target: { value: 'transport' },
  });
  fireEvent.change(screen.getByTestId('item-amount-0'), {
    target: { value: '256.8' },
  });
  fireEvent.change(screen.getByTestId('item-note-0'), {
    target: { value: '高铁票' },
  });
}

function seedDraft(values: ReimbursementFormValues, now?: number) {
  const storage = new MemoryStorage();
  const store = new DraftStore<ReimbursementFormValues>({
    storage,
    now: now ? () => now : undefined,
  });
  store.save(values);
  return { storage, store };
}

const FULL_VALUES: ReimbursementFormValues = {
  applicant: '王五',
  department: 'finance',
  reason: '报销月度办公采购',
  expenseDate: '2026-12-02',
  bankAccount: '6225880123456789',
  invoiceCount: '5',
  items: [
    {
      id: 'seed-row-1',
      date: '2026-12-02',
      category: 'office',
      amount: '99.90',
      note: '打印纸',
    },
  ],
};

class QuotaExhaustedStorage implements KeyValueStorage {
  getItem(): string | null {
    return null;
  }

  setItem(): void {
    const error = new Error('The quota has been exceeded.');
    error.name = 'QuotaExceededError';
    throw error;
  }

  removeItem(): void {}
}

describe('ReimbursementForm end-to-end behaviour', () => {
  beforeEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  afterEach(() => {
    cleanup();
  });

  it('restores the saved draft when reopening the browser and shows the banner', async () => {
    const { store } = seedDraft(FULL_VALUES);
    const network = new FakeNetworkController(true);
    const submitter = vi.fn(async () => successResult());

    render(
      <ReimbursementForm
        deps={{
          draftStore: store,
          network,
          submitter,
          autoSaveDelayMs: 60_000,
        }}
      />,
    );

    expect(await screen.findByTestId('draft-restored')).toBeInTheDocument();
    expect(screen.getByTestId('field-applicant')).toHaveValue('王五');
    expect(screen.getByTestId('field-department')).toHaveValue('finance');
    expect(screen.getByTestId('field-reason')).toHaveValue('报销月度办公采购');
    expect(screen.getByTestId('field-bankAccount')).toHaveValue(
      '6225880123456789',
    );
    expect(screen.getByTestId('item-amount-0')).toHaveValue('99.90');
    expect(screen.getByTestId('item-note-0')).toHaveValue('打印纸');
  });

  it('shows required validation messages and never calls the submitter for an empty form', async () => {
    const emptyStore = new DraftStore<ReimbursementFormValues>({
      storage: new MemoryStorage(),
    });
    const network = new FakeNetworkController(true);
    const submitter = vi.fn(async () => successResult());

    render(
      <ReimbursementForm
        deps={{
          draftStore: emptyStore,
          network,
          submitter,
          autoSaveDelayMs: 60_000,
        }}
      />,
    );

    fireEvent.click(screen.getByTestId('submit-button'));

    expect(await screen.findByTestId('error-applicant')).toHaveTextContent(
      '请填写申请人姓名',
    );
    expect(screen.getByTestId('error-department')).toHaveTextContent(
      '请选择所属部门',
    );
    expect(screen.getByTestId('error-reason')).toHaveTextContent(
      '请填写报销事由',
    );
    expect(screen.getByTestId('error-expenseDate')).toHaveTextContent(
      '请选择费用发生日期',
    );
    expect(screen.getByTestId('error-bankAccount')).toHaveTextContent(
      '请填写收款银行卡号',
    );
    expect(screen.getByTestId('error-invoiceCount')).toHaveTextContent(
      '请填写发票张数',
    );
    expect(screen.getByTestId('error-item-date-0')).toHaveTextContent(
      '请选择明细日期',
    );
    expect(screen.getByTestId('error-item-category-0')).toHaveTextContent(
      '请选择费用类别',
    );
    expect(screen.getByTestId('error-item-amount-0')).toHaveTextContent(
      '请填写金额',
    );
    expect(screen.getByTestId('error-item-note-0')).toHaveTextContent(
      '请填写费用说明',
    );
    expect(submitter).not.toHaveBeenCalled();

    // 补填后，onChange 重新校验会清掉该字段错误。
    fireEvent.change(screen.getByTestId('field-applicant'), {
      target: { value: '赵六' },
    });
    await waitFor(() =>
      expect(screen.queryByTestId('error-applicant')).toBeNull(),
    );
  });

  it('auto-saves typed content to the draft store after the debounce', async () => {
    const { store } = seedDraft(FULL_VALUES);
    const network = new FakeNetworkController(true);
    render(
      <ReimbursementForm
        deps={{ draftStore: store, network, autoSaveDelayMs: 30 }}
      />,
    );

    await screen.findByTestId('draft-restored');
    fireEvent.change(screen.getByTestId('field-applicant'), {
      target: { value: '自动保存的人' },
    });

    await waitFor(() => {
      const loaded = store.load();
      expect(loaded.entry?.values.applicant).toBe('自动保存的人');
    });
  });

  it('deletes the draft and resets the form only after approval succeeds', async () => {
    const { store } = seedDraft(FULL_VALUES);
    const network = new FakeNetworkController(true);
    const submitter = vi.fn(async () => successResult('BXAPPROVED9'));

    render(
      <ReimbursementForm
        deps={{
          draftStore: store,
          network,
          submitter,
          autoSaveDelayMs: 60_000,
        }}
      />,
    );

    await screen.findByTestId('draft-restored');
    fireEvent.click(screen.getByTestId('submit-button'));

    const success = await screen.findByTestId('submit-success');
    expect(success).toHaveTextContent('送审通过，草稿已删除');
    expect(screen.getByTestId('application-id')).toHaveTextContent(
      'BXAPPROVED9',
    );
    expect(submitter).toHaveBeenCalledTimes(1);

    await waitFor(() => expect(store.load().entry).toBeNull());
    expect(screen.getByTestId('field-applicant')).toHaveValue('');
    expect(screen.getByTestId('item-amount-0')).toHaveValue('');
  });

  it('keeps every filled value and the draft when submission fails, then recovers via manual retry', async () => {
    const { store } = seedDraft(FULL_VALUES);
    const network = new FakeNetworkController(true);
    let shouldFail = true;
    const submitter = vi.fn(async (values: ReimbursementFormValues) => {
      if (shouldFail) {
        throw networkError();
      }
      return { ...successResult('BXMANUALOK'), values };
    });

    render(
      <ReimbursementForm
        deps={{
          draftStore: store,
          network,
          submitter,
          baseDelayMs: 15,
          maxAttempts: 3,
          autoSaveDelayMs: 60_000,
        }}
      />,
    );

    await screen.findByTestId('draft-restored');
    fireEvent.click(screen.getByTestId('submit-button'));

    // 自动重试 3 次（含首次）后进入 paused，出现错误区与手动重试按钮。
    const errorBox = await screen.findByTestId('submit-error');
    expect(errorBox).toHaveTextContent('自动重试已达 3 次上限');
    expect(submitter).toHaveBeenCalledTimes(3);

    // 关键断言：失败后表单没有被退回空白。
    expect(screen.getByTestId('field-applicant')).toHaveValue('王五');
    expect(screen.getByTestId('field-department')).toHaveValue('finance');
    expect(screen.getByTestId('field-reason')).toHaveValue('报销月度办公采购');
    expect(screen.getByTestId('item-amount-0')).toHaveValue('99.90');
    expect(screen.getByTestId('item-note-0')).toHaveValue('打印纸');
    // 草稿仍在，没有被删除。
    expect(store.load().entry?.values.applicant).toBe('王五');

    // 网络 / 服务恢复后手动重新送审 → 成功 → 才删草稿、清空表单。
    shouldFail = false;
    fireEvent.click(screen.getByTestId('retry-submit'));

    expect(await screen.findByTestId('submit-success')).toBeInTheDocument();
    expect(screen.getByTestId('application-id')).toHaveTextContent(
      'BXMANUALOK',
    );
    await waitFor(() => expect(store.load().entry).toBeNull());
    expect(screen.getByTestId('field-applicant')).toHaveValue('');
  });

  it('auto-retries without manual click when the signal returns', async () => {
    const storage = new MemoryStorage();
    const store = new DraftStore<ReimbursementFormValues>({ storage });
    const network = new FakeNetworkController(false);
    const submitter = vi
      .fn()
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce(successResult('BXONLINEBACK'));

    render(
      <ReimbursementForm
        deps={{
          draftStore: store,
          network,
          submitter,
          baseDelayMs: 60_000,
          offlinePollMs: 5_000,
          maxAttempts: 5,
          autoSaveDelayMs: 60_000,
        }}
      />,
    );

    fillValidForm();
    fireEvent.click(screen.getByTestId('submit-button'));

    const retryStatus = await screen.findByTestId('retry-status');
    expect(retryStatus).toHaveTextContent('网络信号中断');
    expect(screen.getByTestId('field-applicant')).toHaveValue('李四');
    expect(store.load().entry?.values.applicant).toBe('李四');
    expect(submitter).toHaveBeenCalledTimes(1);

    // 信号恢复：派发 online 事件，协调器立即补试并成功。
    await act(async () => {
      network.setOnline(true);
    });

    expect(await screen.findByTestId('submit-success')).toBeInTheDocument();
    expect(screen.getByTestId('application-id')).toHaveTextContent(
      'BXONLINEBACK',
    );
    expect(submitter).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(store.load().entry).toBeNull());
  });

  it('keeps filling and submitting when browser storage quota is exhausted', async () => {
    const network = new FakeNetworkController(true);
    const submitter = vi.fn(async () => successResult('BXQUOTAOK'));

    render(
      <ReimbursementForm
        deps={{
          storage: new QuotaExhaustedStorage(),
          network,
          submitter,
          autoSaveDelayMs: 20,
          baseDelayMs: 10,
        }}
      />,
    );

    fireEvent.change(screen.getByTestId('field-applicant'), {
      target: { value: '配额场景' },
    });
    expect(
      await screen.findByTestId('storage-quota-warning'),
    ).toBeInTheDocument();

    fillValidForm();
    fireEvent.click(screen.getByTestId('submit-button'));

    expect(await screen.findByTestId('submit-success')).toBeInTheDocument();
    expect(screen.getByTestId('application-id')).toHaveTextContent('BXQUOTAOK');
    expect(submitter).toHaveBeenCalledTimes(1);
  });

  it('does not restore an expired draft from days ago and shows the cleanup notice', async () => {
    const now = new Date('2026-12-07T10:00:00+08:00').getTime();
    const storage = new MemoryStorage();
    const store = new DraftStore<ReimbursementFormValues>({
      storage,
      now: () => now,
    });
    store.save(FULL_VALUES);
    // 把草稿改成 30 天前保存、早已过 24h 存活期。
    const raw = JSON.parse(
      storage.getItem('feedback.reimbursement.drafts.v1') as string,
    ) as { entries: Array<Record<string, unknown>> };
    raw.entries[0].savedAt = now - 30 * 24 * 60 * 60 * 1000;
    raw.entries[0].expiresAt = now - 29 * 24 * 60 * 60 * 1000;
    storage.setItem('feedback.reimbursement.drafts.v1', JSON.stringify(raw));

    const network = new FakeNetworkController(true);
    render(
      <ReimbursementForm
        deps={{
          draftStore: store,
          network,
          now: () => now,
          autoSaveDelayMs: 60_000,
        }}
      />,
    );

    expect(await screen.findByTestId('draft-cleaned')).toBeInTheDocument();
    expect(screen.getByTestId('field-applicant')).toHaveValue('');
    expect(screen.queryByTestId('draft-restored')).toBeNull();
  });

  it('adds and removes expense rows and validates nested fields', async () => {
    const network = new FakeNetworkController(true);
    render(<ReimbursementForm deps={{ network, autoSaveDelayMs: 60_000 }} />);

    expect(screen.getByTestId('expense-row-0')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('add-item'));
    expect(screen.getByTestId('expense-row-1')).toBeInTheDocument();
    expect(screen.getByTestId('remove-item-0')).toBeEnabled();

    fireEvent.click(screen.getByTestId('remove-item-1'));
    await waitFor(() =>
      expect(screen.queryByTestId('expense-row-1')).toBeNull(),
    );
    // 至少保留一行，删除按钮在仅剩一行时禁用。
    expect(screen.getByTestId('remove-item-0')).toBeDisabled();
  });
});
