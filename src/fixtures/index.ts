/**
 * fixtures/index.ts
 *
 * Custom Playwright fixtures that inject ChatAgent and ProductPage
 * into every test via destructuring: async ({ chatAgent, productPage }) => {}
 * Import this instead of @playwright/test to get typed fixture support.
 *
 * Used by tests/sanity.spec.ts and tests/shopping-agent.spec.ts. Both fixtures
 * wrap the SAME per-test `page`, so ProductPage still needs
 * `productPage.setContext(chatAgent.root)` after `openChat()` to point at the
 * chat iframe (OPERATING-RULES.md "Conventions"). Fixtures are test-scoped:
 * a fresh ChatAgent/ProductPage per test, no teardown needed (they hold no
 * resources beyond the page Playwright already closes).
 */
import { test as base, expect } from "@playwright/test";
import { ChatAgent } from "../pages/ChatAgent";
import { ProductPage } from "../pages/ProductPage";

/** The two page objects injected into every test that imports this `test`. */
type Fixtures = {
  chatAgent: ChatAgent;
  productPage: ProductPage;
};

/**
 * Playwright's `test`, extended with `chatAgent` and `productPage`.
 * Each fixture is created lazily — only when a test destructures it.
 */
export const test = base.extend<Fixtures>({
  chatAgent: async ({ page }, use) => {
    await use(new ChatAgent(page));
  },
  productPage: async ({ page }, use) => {
    await use(new ProductPage(page));
  },
});

// Re-exported so specs import both `test` and `expect` from one place.
export { expect };
