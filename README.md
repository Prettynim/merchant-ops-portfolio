# Merchant Operations & Storefront Test Automation

A sanitized portfolio version of a production merchant-operations and storefront
test-automation platform. Internal system names, endpoints, merchant data,
screenshots, and operating documents have been removed. The sample code uses
fictional data and demonstrates the design patterns only.

A sanitized portfolio project about merchant operations and storefront test
automation. It contains no employer source code, data, screenshots or internal
names. The code and demo store were written as standalone examples.

## Skills shown

| Area | Where |
| --- | --- |
| Playwright + TypeScript, page objects, role-based locators | [`e2e/`](e2e) |
| Verdict logic where missing evidence stays `UNKNOWN` | [`src/storeVerdict.ts`](src/storeVerdict.ts) |
| Approval-gated, throttled writes | [`src/guardrails.js`](src/guardrails.js) |
| Result checks after a write | [`src/result-check.js`](src/result-check.js) |
| Failure triage by owner | [`src/triage.js`](src/triage.js) |
| Reports that name their baseline | [`src/report.js`](src/report.js) |
| Unit tests | [`tests/`](tests) |
| CI with GitHub Actions | [`.github/workflows/test.yml`](.github/workflows/test.yml) |
| System design | diagrams below, [`docs/`](docs) |

## Design

```mermaid
flowchart LR
    Pull["Read store state"] --> Verdict["Classify"]
    Verdict --> Card["Proposed action"]
    Card --> Approve{"Person approves?"}
    Approve -->|no| Stop["Nothing is sent"]
    Approve -->|yes| Guard{"Guardrails pass?"}
    Guard -->|no| Refused["Refused, rule named"]
    Guard -->|yes| Send["Send"] --> Check["Re-read and verify"]
```

```mermaid
flowchart TD
    A["Page signals"] --> B{"Page loaded?"}
    B -->|no| U["UNKNOWN"]
    B -->|yes| C{"Password form?"}
    C -->|yes| P["PASSWORD_PROTECTED"]
    C -->|no| D{"Assistant present?"}
    D -->|yes| H["HEALTHY"]
    D -->|no| M["WIDGET_MISSING"]
```

## Demo store

The tests run against a small made-up store in [`demo/store.html`](demo/store.html).

![Demo store with the assistant open](docs/images/demo-store.png)

## Design principles

1. **Approval before writes.** Automation prepares the action; a person approves it.
2. **Guardrails are explicit.** Every refusal names the rule that blocked the action.
3. **Unknown is not failure.** Missing evidence is reported as `UNKNOWN`.
4. **Verify after writing.** A successful request is not proof the state changed.
5. **Throttle by merchant and step.** Retries cannot hammer a single merchant.
6. **Reports name their baseline.** Every delta says which day it compares against.

## Run it

```bash
npm ci
npm test                          # guardrail unit tests
npx playwright install chromium
npm run test:e2e                  # browser tests against the demo store
```
