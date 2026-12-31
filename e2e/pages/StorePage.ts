import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Locator, Page } from '@playwright/test';
import type { Signals } from '../../src/storeVerdict';

const STORE = pathToFileURL(path.join(__dirname, '../../demo/store.html')).href;

/** Page object for the demo store. Role-based locators first. */
export class StorePage {
  readonly openButton: Locator;
  readonly assistant: Locator;
  readonly results: Locator;
  readonly cartCount: Locator;

  constructor(private readonly page: Page) {
    this.openButton = page.getByRole('button', { name: /shop assistant/i });
    this.assistant = page.getByRole('region', { name: 'Shop assistant' });
    this.results = this.assistant.getByRole('listitem');
    this.cartCount = page.getByTestId('cart-count');
  }

  async goto(mode?: 'password' | 'nowidget' | 'empty'): Promise<void> {
    await this.page.goto(mode ? `${STORE}?mode=${mode}` : STORE);
  }

  async ask(suggestion: string): Promise<void> {
    await this.openButton.click();
    await this.assistant.getByRole('button', { name: suggestion }).click();
  }

  /** Structural signals only: page copy never decides a verdict. */
  async signals(): Promise<Signals> {
    return {
      loaded: true,
      passwordForm: (await this.page.locator('input[type="password"]').count()) > 0,
      widget: (await this.openButton.count()) > 0,
    };
  }
}
