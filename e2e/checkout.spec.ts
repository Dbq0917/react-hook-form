import { expect, type Page, test } from '@playwright/test';

declare global {
  interface Window {
    __CHECKOUT_ORDER_API__?: {
      calls: unknown[];
      orders: Array<{ id: string }>;
      setDelay: (delayMs: number) => void;
      setFailNext: (count?: number, message?: string, status?: number) => void;
    };
  }
}

const STORAGE_PREFIX = 'feedback.checkout.submissions.v1:';

const IDENTICAL_FORM = {
  recipientName: '张伟',
  phone: '13800138000',
  address: '上海市浦东新区张江高科技园区博云路2号5层',
  amount: '299',
};

const OTHER_ADDRESS = '北京市海淀区中关村大街27号中关村大厦12层';
const OTHER_AMOUNT = '399';

type FormOverrides = Partial<typeof IDENTICAL_FORM>;

const gotoCheckout = async (page: Page) => {
  await page.goto('/checkout');
  await expect(page.getByTestId('checkout-submit')).toBeVisible();
};

const fillCheckoutForm = async (page: Page, overrides: FormOverrides = {}) => {
  const values = { ...IDENTICAL_FORM, ...overrides };
  await page.getByTestId('ck-recipientName').fill(values.recipientName);
  await page.getByTestId('ck-phone').fill(values.phone);
  await page.getByTestId('ck-address').fill(values.address);
  await page.getByTestId('ck-amount').fill(values.amount);
};

const getApiCallCount = (page: Page): Promise<number> =>
  page.evaluate(() => window.__CHECKOUT_ORDER_API__?.calls.length ?? 0);

const getOrderIds = (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    (window.__CHECKOUT_ORDER_API__?.orders ?? []).map((order) => order.id),
  );

const getGuardRecordKeys = (page: Page): Promise<string[]> =>
  page.evaluate(
    (prefix) =>
      Object.keys(window.localStorage).filter((key) => key.startsWith(prefix)),
    STORAGE_PREFIX,
  );

const waitForPendingRecord = (page: Page): Promise<void> =>
  expect
    .poll(
      async () =>
        page.evaluate((prefix) => {
          const key = Object.keys(window.localStorage).find((item) =>
            item.startsWith(prefix),
          );
          return key ? window.localStorage.getItem(key) : null;
        }, STORAGE_PREFIX),
      { timeout: 5000 },
    )
    .toContain('"status":"pending"');

test.describe('checkout duplicate submission protection', () => {
  test('keeps required validation and inline error messages intact', async ({
    page,
  }) => {
    await gotoCheckout(page);

    await page.getByTestId('checkout-submit').click();

    await expect(page.getByTestId('error-recipientName')).toHaveText(
      '请填写收货人姓名',
    );
    await expect(page.getByTestId('error-phone')).toHaveText('请填写手机号');
    await expect(page.getByTestId('error-address')).toHaveText(
      '请填写收货地址',
    );
    await expect(page.getByTestId('ck-recipientName')).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    expect(await getApiCallCount(page)).toBe(0);

    await page.getByTestId('ck-phone').fill('12345');
    await page.getByTestId('checkout-submit').click();
    await expect(page.getByTestId('error-phone')).toHaveText(
      '请输入正确的 11 位手机号',
    );

    await page.getByTestId('ck-amount').fill('');
    await page.getByTestId('checkout-submit').click();
    await expect(page.getByTestId('error-amount')).toHaveText('请填写订单金额');
    expect(await getApiCallCount(page)).toBe(0);
  });

  test('coalesces two synchronous submit triggers into one order', async ({
    page,
  }) => {
    await gotoCheckout(page);
    await fillCheckoutForm(page);
    await page.evaluate(() => window.__CHECKOUT_ORDER_API__?.setDelay(800));

    await page.evaluate(() => {
      const form = document.querySelector<HTMLFormElement>(
        '[data-checkout-form]',
      );
      form?.requestSubmit();
      form?.requestSubmit();
    });

    await expect(page.getByTestId('checkout-success')).toBeVisible({
      timeout: 15_000,
    });
    expect(await getApiCallCount(page)).toBe(1);
    const orderIds = await getOrderIds(page);
    expect(orderIds).toHaveLength(1);
    await expect(page.getByTestId('order-id')).toHaveText(
      orderIds[0] as string,
    );
  });

  test('recognizes a repeated submit on the same page after success', async ({
    page,
  }) => {
    await gotoCheckout(page);
    await fillCheckoutForm(page);

    await page.getByTestId('checkout-submit').click();
    await expect(page.getByTestId('checkout-success')).toBeVisible();
    const firstOrderId =
      (await page.getByTestId('order-id').textContent()) ?? '';
    expect(await getApiCallCount(page)).toBe(1);

    await page.getByTestId('checkout-submit').click();

    await expect(page.getByTestId('duplicate-notice')).toBeVisible();
    await expect(page.getByTestId('duplicate-order-id')).toHaveText(
      firstOrderId,
    );
    expect(await getApiCallCount(page)).toBe(1);
  });

  test('deduplicates the identical payload across two open tabs', async ({
    page,
  }) => {
    const context = page.context();
    const secondPage = await context.newPage();

    try {
      await gotoCheckout(page);
      await gotoCheckout(secondPage);
      await fillCheckoutForm(page);
      await fillCheckoutForm(secondPage);
      await page.evaluate(() => window.__CHECKOUT_ORDER_API__?.setDelay(1200));
      await secondPage.evaluate(() =>
        window.__CHECKOUT_ORDER_API__?.setDelay(1200),
      );

      await page.getByTestId('checkout-submit').click();
      await expect(page.getByTestId('checkout-submit')).toBeDisabled();
      await waitForPendingRecord(page);

      await secondPage.getByTestId('checkout-submit').click();

      await expect(page.getByTestId('checkout-success')).toBeVisible({
        timeout: 20_000,
      });
      const firstOrderId =
        (await page.getByTestId('order-id').textContent()) ?? '';

      await expect(secondPage.getByTestId('duplicate-notice')).toBeVisible({
        timeout: 20_000,
      });
      await expect(secondPage.getByTestId('duplicate-order-id')).toHaveText(
        firstOrderId,
      );

      expect(await getApiCallCount(page)).toBe(1);
      expect(await getApiCallCount(secondPage)).toBe(0);
      expect(await getGuardRecordKeys(page)).toHaveLength(1);
    } finally {
      await secondPage.close();
    }
  });

  test('recognizes the same order after reload and resubmit', async ({
    page,
  }) => {
    await gotoCheckout(page);
    await fillCheckoutForm(page);

    await page.getByTestId('checkout-submit').click();
    await expect(page.getByTestId('checkout-success')).toBeVisible();
    const firstOrderId =
      (await page.getByTestId('order-id').textContent()) ?? '';

    await page.reload();
    await expect(page.getByTestId('checkout-submit')).toBeVisible();

    await fillCheckoutForm(page);
    await page.getByTestId('checkout-submit').click();

    await expect(page.getByTestId('duplicate-notice')).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId('duplicate-order-id')).toHaveText(
      firstOrderId,
    );
    expect(await getApiCallCount(page)).toBe(0);
  });

  test('treats changed address or amount as a brand new order', async ({
    page,
  }) => {
    await gotoCheckout(page);
    await fillCheckoutForm(page);
    const initialFingerprint =
      (await page.getByTestId('fingerprint').textContent()) ?? '';

    await page.getByTestId('checkout-submit').click();
    await expect(page.getByTestId('checkout-success')).toBeVisible();
    const order299 = (await page.getByTestId('order-id').textContent()) ?? '';
    expect(await getApiCallCount(page)).toBe(1);

    await page.getByTestId('ck-address').fill(OTHER_ADDRESS);
    await expect(page.getByTestId('fingerprint')).not.toHaveText(
      initialFingerprint,
    );
    await page.getByTestId('checkout-submit').click();
    await expect(page.getByTestId('order-id')).not.toHaveText(order299);
    const orderOtherAddress =
      (await page.getByTestId('order-id').textContent()) ?? '';
    expect(orderOtherAddress).not.toBe(order299);
    expect(await getApiCallCount(page)).toBe(2);

    await page.getByTestId('ck-amount').fill(OTHER_AMOUNT);
    await expect(page.getByTestId('summary-amount')).toHaveText('¥399.00');
    await page.getByTestId('checkout-submit').click();
    await expect(page.getByTestId('order-id')).not.toHaveText(
      orderOtherAddress,
    );
    const order399 = (await page.getByTestId('order-id').textContent()) ?? '';
    expect(order399).not.toBe(order299);
    expect(await getApiCallCount(page)).toBe(3);
    expect(await getOrderIds(page)).toHaveLength(3);
  });

  test('really sends again after an explicit server failure and then dedupes', async ({
    page,
  }) => {
    await gotoCheckout(page);
    await fillCheckoutForm(page);
    await page.evaluate(() => window.__CHECKOUT_ORDER_API__?.setFailNext(1));

    await page.getByTestId('checkout-submit').click();
    const errorBox = page.getByTestId('checkout-submit-error');
    await expect(errorBox).toBeVisible();
    await expect(errorBox).toContainText('模拟明确失败');
    expect(await getApiCallCount(page)).toBe(1);

    await page.getByTestId('checkout-submit').click();
    await expect(page.getByTestId('checkout-success')).toBeVisible({
      timeout: 15_000,
    });
    expect(await getApiCallCount(page)).toBe(2);
    const recoveredOrderId =
      (await page.getByTestId('order-id').textContent()) ?? '';

    await page.getByTestId('checkout-submit').click();
    await expect(page.getByTestId('duplicate-notice')).toBeVisible();
    await expect(page.getByTestId('duplicate-order-id')).toHaveText(
      recoveredOrderId,
    );
    expect(await getApiCallCount(page)).toBe(2);
  });

  test('keeps different payloads independent when submitted from two tabs', async ({
    page,
  }) => {
    const context = page.context();
    const secondPage = await context.newPage();

    try {
      await gotoCheckout(page);
      await gotoCheckout(secondPage);
      await fillCheckoutForm(page);
      await fillCheckoutForm(secondPage, {
        address: OTHER_ADDRESS,
        amount: OTHER_AMOUNT,
      });

      await page.getByTestId('checkout-submit').click();
      await secondPage.getByTestId('checkout-submit').click();

      await expect(page.getByTestId('checkout-success')).toBeVisible({
        timeout: 15_000,
      });
      await expect(secondPage.getByTestId('checkout-success')).toBeVisible({
        timeout: 15_000,
      });

      expect(await getApiCallCount(page)).toBe(1);
      expect(await getApiCallCount(secondPage)).toBe(1);

      const orderIdA = (await page.getByTestId('order-id').textContent()) ?? '';
      const orderIdB =
        (await secondPage.getByTestId('order-id').textContent()) ?? '';
      expect(orderIdA).not.toBe(orderIdB);
    } finally {
      await secondPage.close();
    }
  });
});
