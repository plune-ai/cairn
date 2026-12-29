import { test, expect } from '@playwright/test';

test('places an order', async ({ request }) => {
  await test.step('open the cart', async () => undefined);
  await test.step('pay', async () => {
    await request.post('http://localhost:4173/api/orders', { data: { qty: 1 } });
  });
  await test.step('see the receipt', async () => undefined);
});

test('shows the total', async () => {
  await test.step('open the cart', async () => undefined);
  await test.step('read the total', async () => {
    await test.step('format the sum', async () => {
      expect('Total: 12').toBe('Total: 10');
    });
  });
});

test('applies a coupon', async () => {
  await test.step('open the cart', async () => undefined);
  await test.step('enter the coupon', async () => {
    throw new Error('coupon service gave no answer');
  });
  await test.step('see the discount', async () => undefined);
});

test('waits for the courier', async () => {
  test.setTimeout(700);
  await test.step('open the order', async () => undefined);
  await test.step('wait for the courier', async () => {
    await new Promise(() => {});
  });
});
