# 6-Month Reconciliation Drift Checker ("Same Difference, New Name")

A 100% browser-local, zero-AI reconciliation checker for monthly close files (.csv and .xlsx).

It compares up to 6 months of reconciling items using deterministic integer-cent math and catches the same dollar difference reappearing under different explanations month after month (for example, $4,312 called "timing" in Oct, "deposits in transit" in Nov, and "bank fees to research" in Dec).

## Privacy Guarantee

- Runs 100% in your browser — no file upload.
- Static client-side TypeScript bundle served with Content-Security-Policy: connect-src 'none'. Your books never leave your machine.

## What v1 Checks

1. Exact Amount Repeats (ON by default): Flags any exact signed dollar amount appearing across 2+ calendar months, showing every month and every label it wore (highlighting label changes).
2. Sign-Flip & Bounce Detection (ON by default): Matches opposite-sign exact amounts across months with an explicit net sum. A reversal that nets to $0.00 and never returns is separated as Likely Resolved Reversal; one that returns in a later month is flagged prominently as Bouncing ("Playing Catch").
3. Within-$1 Rounding List (OFF by default): Separate opt-in list for same-sign amounts within $1.00 across months so the first run never overwhelms a reviewer with rounding noise.
4. Minimum Dollar Threshold: Editable floor (default $25, changeable to $0) so you aren't chasing $6.
5. Known-Item Sign-Off ("I know about this one"): Mark expected repeats (such as a $35 monthly bank fee) with reviewer name, date, and optional note. Scoped per dataset in localStorage and exportable to CSV/JSON as audit evidence (with spreadsheet formula-injection neutralization).

Includes a 1-click "Load 6-Month Sample Close" dataset so you can test every rule immediately.

## Local Development & Tests

    npm install
    npm test
    npm run build
    npm run dev

## Need a Silent Failure Audit?

I run a $149 Read-Only Silent Failure Audit for backend, billing, and reconciliation pipelines: 48-hour written report with patch recommendations, no meetings, no production writes (fix PRs quoted separately).

- Details: https://sahil-portfolio-14d.pages.dev/#silent-failure-audit
- Direct checkout: https://wise.com/pay/r/13sEZQwK3deKoxU
