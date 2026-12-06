import { expect, type Page, test } from '@playwright/test';

test.describe('Reimbursement draft resilience', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/reimbursement');
    await expect(
      page.getByRole('heading', { name: '费用报销单' }),
    ).toBeVisible();
  });

  async function fillValidForm(page: Page) {
    await page.getByTestId('field-applicant').fill('李四');
    await page.getByTestId('field-department').selectOption('engineering');
    await page.getByTestId('field-reason').fill('赴客户现场实施差旅报销');
    await page.getByTestId('field-expenseDate').fill('2026-12-01');
    await page.getByTestId('field-bankAccount').fill('6222021234567890');
    await page.getByTestId('field-invoiceCount').fill('2');
    await page.getByTestId('item-date-0').fill('2026-12-01');
    await page.getByTestId('item-category-0').selectOption('transport');
    await page.getByTestId('item-amount-0').fill('256.8');
    await page.getByTestId('item-note-0').fill('高铁票');
  }

  test('validates required fields and blocks submission', async ({ page }) => {
    await page.getByTestId('submit-button').click();
    await expect(page.getByTestId('error-applicant')).toHaveText(
      '请填写申请人姓名',
    );
    await expect(page.getByTestId('error-department')).toHaveText(
      '请选择所属部门',
    );
    await expect(page.getByTestId('error-reason')).toHaveText('请填写报销事由');
    await expect(page.getByTestId('error-item-amount-0')).toHaveText(
      '请填写金额',
    );
    await expect(page.getByTestId('submit-success')).toHaveCount(0);
  });

  test('submits successfully, shows the application id and removes the draft', async ({
    page,
  }) => {
    await fillValidForm(page);
    await page.getByTestId('submit-button').click();
    await expect(page.getByTestId('submit-success')).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByTestId('application-id')).toHaveText(/^BX/);

    await page.reload();
    await expect(page.getByTestId('draft-restored')).toHaveCount(0);
    await expect(page.getByTestId('field-applicant')).toHaveValue('');
  });

  test('restores the draft after reopening the browser', async ({ page }) => {
    await page.getByTestId('field-applicant').fill('重开浏览器接着填');
    await expect
      .poll(
        async () =>
          page.evaluate(() =>
            localStorage.getItem('feedback.reimbursement.drafts.v1'),
          ),
        { timeout: 5_000 },
      )
      .toContain('重开浏览器接着填');

    await page.reload();
    await expect(page.getByTestId('draft-restored')).toBeVisible({
      timeout: 5_000,
    });
    await expect(page.getByTestId('field-applicant')).toHaveValue(
      '重开浏览器接着填',
    );
  });

  test('sweeps month-old expired drafts so they never cover the new form', async ({
    page,
  }) => {
    await page.evaluate(() => {
      const oldDraft = {
        version: 1,
        id: 'draft-last-month',
        values: { applicant: '上个月作废的人' },
        createdAt: Date.now() - 30 * 86_400_000,
        savedAt: Date.now() - 30 * 86_400_000,
        expiresAt: Date.now() - 29 * 86_400_000,
      };
      localStorage.setItem(
        'feedback.reimbursement.drafts.v1',
        JSON.stringify({ version: 1, entries: [oldDraft] }),
      );
      localStorage.setItem(
        'feedback.reimbursement.draft-active.v1',
        'draft-last-month',
      );
    });

    await page.reload();
    await expect(page.getByTestId('draft-cleaned')).toBeVisible({
      timeout: 5_000,
    });
    await expect(page.getByTestId('draft-cleaned')).toContainText('过期 1 条');
    await expect(page.getByTestId('field-applicant')).toHaveValue('');
  });

  test('keeps values offline and auto-retries after the signal returns', async ({
    page,
  }) => {
    await fillValidForm(page);
    await page.locator('[data-testid="debug-panel"] summary').click();
    await page.getByTestId('debug-network-toggle').click();
    await expect(page.getByTestId('debug-network-toggle')).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    await page.getByTestId('submit-button').click();
    await expect(page.getByTestId('retry-status')).toContainText(
      '网络信号中断',
      { timeout: 5_000 },
    );
    await expect(page.getByTestId('field-applicant')).toHaveValue('李四');

    // 回到有信号：无需再点送审，online 事件触发自动续审。
    await page.getByTestId('debug-network-toggle').click();
    await expect(page.getByTestId('submit-success')).toBeVisible({
      timeout: 10_000,
    });
  });

  test('continues filling and submitting when storage quota is exhausted', async ({
    page,
  }) => {
    await page.locator('[data-testid="debug-panel"] summary').click();
    await page.getByTestId('debug-quota-toggle').click();
    await expect(page.getByTestId('storage-quota-warning')).toBeVisible({
      timeout: 5_000,
    });

    await fillValidForm(page);
    await page.getByTestId('submit-button').click();
    await expect(page.getByTestId('submit-success')).toBeVisible({
      timeout: 10_000,
    });
  });
});
