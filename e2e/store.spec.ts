import { expect, test } from '@playwright/test';
import { storeVerdict } from '../src/storeVerdict';
import { StorePage } from './pages/StorePage';

test.describe('shop assistant', () => {
  test('a shopper can add a suggested product to the cart', async ({ page }) => {
    const store = new StorePage(page);
    await store.goto();
    await store.ask('Trail boots');
    await expect(store.results).toHaveCount(2);
    await store.results.first().getByRole('button', { name: 'Add to cart' }).click();
    await expect(store.cartCount).toHaveText('1');
  });

  test('an empty answer shows no products', async ({ page }) => {
    const store = new StorePage(page);
    await store.goto('empty');
    await store.ask('Tents');
    await expect(store.results).toHaveCount(0);
  });
});

test.describe('store verdict', () => {
  for (const [mode, expected] of [
    [undefined, 'HEALTHY'],
    ['password', 'PASSWORD_PROTECTED'],
    ['nowidget', 'WIDGET_MISSING'],
  ] as const) {
    test(`${mode ?? 'normal'} store reads ${expected}`, async ({ page }) => {
      const store = new StorePage(page);
      await store.goto(mode);
      expect(storeVerdict(await store.signals())).toBe(expected);
    });
  }

  test('no evidence reads UNKNOWN', () => {
    expect(storeVerdict(null)).toBe('UNKNOWN');
  });
});
