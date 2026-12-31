// tests/webhook-no-config.spec.ts
//
// Pins: OPERATING-RULES.md §2c ('No configurations found for the advertiser' => webhooks are never
// registered). Module: webhook-list.ts (noConfigGate), read by the Merchant Fixer's segment audit
// and the pasted-list /mf/webhooks/register before each POST. States: found (hold as
// no_configurations, verbatim sentence kept) · clean (payload read, sentence absent) · unknown
// (payload unread — held as onboarding_unread, never written).
import { test, expect } from "@playwright/test";
import { noConfigGate } from "../tools/modules/webhook-list";

// "No configurations found for the advertiser" on the Onboarding tab ⇒ webhooks are never
// registered by the Merchant Fixer (segment audit + pasted-list register). UNKNOWN ≠ clean.
test.describe("noConfigGate", () => {
  // The sentence on a step's error inside onboardingSummary is found and returned verbatim.
  test("found anywhere in the onboarding summary, verbatim", () => {
    const g = noConfigGate({ onboardingSummary: { steps: { webhookRegistration: {
      success: false, error: "No configurations found for the advertiser sample-store.example" } } } });
    expect(g.state).toBe("found");
    expect(g.state === "found" && g.text).toContain("No configurations found for the advertiser");
  });

  // Matching ignores case and singular/plural, and also scans the rollup's failed-step reasons.
  test("case-insensitive, in a rollup reason too", () => {
    expect(noConfigGate({ onboardingOverallStatus: { failedSteps: [{ reason: "no configuration found for advertiser abc" }] } }).state).toBe("found");
  });

  // A read payload without the sentence => clean.
  test("read and absent ⇒ clean", () => {
    expect(noConfigGate({ onboardingSummary: { steps: {} } }).state).toBe("clean");
  });

  // null / undefined / non-object payload => UNKNOWN. Guards §0: unread treated as clean and written.
  test("unread payload ⇒ UNKNOWN, never clean", () => {
    expect(noConfigGate(null).state).toBe("unknown");
    expect(noConfigGate(undefined).state).toBe("unknown");
    expect(noConfigGate("oops").state).toBe("unknown");
  });
});
