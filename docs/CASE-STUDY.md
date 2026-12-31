# Case Study

## Problem

Thousands of merchants onboard through a multi-step pipeline. When a merchant
stalls, the reason is spread across portal state, indexing stages, and
storefront behavior. Operators spent their time hunting for which merchants
were stuck, why, and who could unblock them.

## Approach

I built an operations hub over the onboarding data plus a storefront test
suite:

- Daily pulls classify every merchant and surface the top blockers first.
- Each stuck merchant gets one plain-language verdict and the next safe step.
- Remediation actions are prepared automatically but require human approval.
- Every write is verified by re-reading state; unreadable results stay
  `UNKNOWN` instead of being reported as failures.
- Storefront checks combine a fast HTTP probe with browser automation only
  where needed.

## Outcomes

- Coverage across thousands of storefronts.
- A large unit-test suite pinning the operating rules.
- Zero remediation sends without human review.
- Daily reporting with named baselines, so deltas are auditable.

## What I would do next

- Move from scheduled pulls to event-driven state changes.
- Add contract tests against the portal APIs.
- Publish a small set of anonymized operational metrics as a dashboard.
