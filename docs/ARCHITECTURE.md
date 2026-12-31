# Architecture

## Two halves

| Half | Question it answers |
| --- | --- |
| Merchant operations | Is this merchant onboarded correctly, and if not, who owns the next step? |
| Storefront automation | Does the customer-facing widget actually work on this store? |

## Flow

1. Pull merchant state from the onboarding portal APIs.
2. Classify each merchant: healthy, stuck, blocked on merchant, blocked on safety,
   or waiting on an internal step.
3. For stuck merchants, compute the next safe action.
4. Present actions as review cards. Nothing is sent without human approval.
5. After an approved write, re-read the merchant state and verify the change.
6. Record every write in a persistent ledger with merchant, step, actor, and result.
7. Summarize the day in a report that names its comparison baseline.

## Storefront checks

- A fast HTTP presence check runs first.
- A full browser check runs only when the fast check is inconclusive.
- Results from the last seven days are reused to avoid redundant browser runs.
- Screenshot capture is a fallback for visual confirmation, not the primary signal.

## Safety controls

- A step is retriggered only when it is missing and has never been triggered.
- One write run per day, with per-merchant and per-step cooldowns.
- A daily cap on expensive rebuild operations.
- Every refusal is recorded with the guardrail that caused it.
