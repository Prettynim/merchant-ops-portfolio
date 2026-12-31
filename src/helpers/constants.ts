/**
 * Shared constants used across page objects.
 *
 * Kept in one file so ChatAgent and ProductPage agree on what an
 * "add to cart" button is — two copies of a locator rule drift (the same
 * reason OPERATING-RULES.md §5 gives for verdict functions).
 */

/**
 * Matches add-to-cart button labels across EN, ES, FR, DE, PT, IT, NL store locales.
 *
 * Used as the accessible-name filter in `getByRole("button", { name: ADD_TO_CART_REGEX })`
 * (locator ladder tier 1, OPERATING-RULES.md "Locators"). Case-insensitive,
 * unanchored substring match, e.g. "Add to cart", "Buy now", "Ajouter au panier",
 * "In den Warenkorb" does NOT match but "Jetzt kaufen" does. Because it is
 * unanchored and includes "buy", it can also match unrelated buttons such as
 * "Buy it with Shop Pay" — callers scope it to a product card first.
 * Consumers: ChatAgent.ts, ProductPage.ts.
 */
export const ADD_TO_CART_REGEX = /add to|buy|purchase|añadir|agregar|ajouter|kaufen|comprar|adicionar|aggiungi|toevoegen/i;
