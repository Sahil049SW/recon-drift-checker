# 6-Month Reconciliation Drift Checker ("Same Difference, New Name")

**Try the live tool:** [https://recon-drift-checker.sahilswain112.workers.dev](https://recon-drift-checker.sahilswain112.workers.dev)

Open that link in your browser, then click **Load 6-Month Sample Close** to run the built-in sample right away. No install and no file upload.

A 100% browser-local, zero-AI reconciliation checker for monthly close files (.csv and .xlsx).

It compares up to 6 months of reconciling items using deterministic integer-cent math and catches the same dollar difference reappearing under different explanations month after month (for example, $4,312 called "timing" in Oct, "deposits in transit" in Nov, and "bank fees to research" in Dec).

## Privacy Guarantee

- Runs 100% in your browser — no file upload.
- Static client-side TypeScript bundle served with Content-Security-Policy: connect-src 'none'. Your books never leave your machine.

## What v2 Checks

1. Exact Amount Repeats (ON by default): Flags any exact signed dollar amount appearing across 2+ calendar months, showing every month and every label it wore (highlighting label changes). If that absolute amount is already classified as a sign-flip, it appears only under Sign-Flip so one reconciling problem is never listed twice.
2. Sign-Flip & Bounce Detection (ON by default): Matches opposite-sign exact amounts across months with an explicit net sum. A reversal that nets to $0.00 and never returns is separated as Likely Resolved Reversal; one that returns in a later month is flagged prominently as Bouncing ("Playing Catch").
3. Within-$1 Rounding List (OFF by default): Separate opt-in list for same-sign amounts within $1.00 across months so the first run never overwhelms a reviewer with rounding noise.
4. Minimum Dollar Threshold: Editable floor (default $25, changeable to $0) so you aren't chasing $6.
5. Known-Item Sign-Off ("I know about this one"): Mark expected repeats (such as a $35 monthly bank fee) with reviewer name, date, and optional note. A saved sign-off stays active for 3 calendar months and while the item has not picked up a new or altered label. After 3 months, or if a new label appears, the card re-asks the reviewer and shows the prior reviewer and date. An older label that simply drops out of the rolling 6-month window does not count as a label change. You'll be asked again after 3 months or if a new label appears. Name the company or books to keep those sign-offs with that company across later months, including files that have no Account column. Pick a company you used before from the list. Loading a new file set clears the company field so a previous company cannot silently approve the new files. If no company is named, sign-offs stay with that exact file set and do not carry to a different load. After you name the company, use Move this file set's sign-offs to put those saved items, including v1/v2 sign-offs, into the chosen company. That move is explicit, does not overwrite a company sign-off already saved for the same item, and removes the moved items from the file-set store. Within a company, a sign-off applies only when the accounts on the item are exactly the same as when it was signed off. A sign-off made on files without accounts carries over only to other files without accounts, and any other account appears unreviewed. The move keeps the accounts of an older sign-off even when its item is hidden, and leaves the sign-off on its file set if the files have accounts but that item cannot be found. The built-in sample stays separate and does not use a company. v1/v2 sign-offs saved on the built-in sample are migrated into the sample store. Loading files replaces the current data, so sample rows and uploaded rows are not mixed. Exportable to CSV/JSON as audit evidence, including the company, active / expired / unreviewed status, and spreadsheet formula-injection neutralization.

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
