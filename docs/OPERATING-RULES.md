# Operating Rules

- No remediation write is sent without human approval.
- A step is retriggered only when it is missing and has never been triggered.
- Every refusal names the guardrail that blocked it.
- An unreadable verification result is `UNKNOWN`, never a failure verdict.
- Write volume is capped per hour, per merchant, and per step.
- Every report names the baseline day its deltas compare against.
- Expensive rebuild operations have their own daily cap and approval card.
