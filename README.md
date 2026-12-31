# Merchant Operations & Storefront Test Automation

A sanitized portfolio version of a production merchant-operations and storefront
test-automation platform. Internal system names, endpoints, merchant data,
screenshots, and operating documents have been removed. The sample code uses
fictional data and demonstrates the design patterns only.

## What the production system did

- Monitored onboarding state for 8,000+ e-commerce storefronts.
- Detected stuck onboarding steps and grouped failures by owner and next action.
- Ran browser-based storefront checks for an AI shopping assistant.
- Required human approval before any remediation write.
- Re-checked every write automatically; an unreadable result stayed `UNKNOWN`,
  never a false failure.
- Produced daily and weekly operations reports.
- Was covered by 1,900+ unit tests.

## Design principles

1. **Approval before writes.** Automation prepares the action; a person approves it.
2. **Guardrails are explicit.** Every refusal names the rule that blocked the action.
3. **Unknown is not failure.** Missing evidence is reported as `UNKNOWN`.
4. **Verify after writing.** A successful request is not proof the state changed.
5. **Throttle by merchant and step.** Retries cannot hammer a single merchant.
6. **Reports name their baseline.** Every delta says which day it compares against.

## Repository contents

- `src/guardrails.js` — approval, eligibility, and throttle rules.
- `src/result-check.js` — post-write verification and `UNKNOWN` handling.
- `tests/` — unit tests for the rules above.
- `docs/ARCHITECTURE.md` — system design and data flow.
- `examples/sample-merchants.json` — fictional sample data.

## Run the sample tests

```bash
node --test
```

No dependencies are required.

## Demo hub

```bash
npm run demo
```

Serves fictional merchant classifications as JSON.
