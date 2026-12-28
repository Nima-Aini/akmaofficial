# AKMA — Torob and paid-only orders

Branch `fix/verified-checkout-result` · last verified production commit `19a99a35bfc0f96140cead532a79b971f07d0add`.
The commit recorded at each checkpoint identifies the code under review. The log-only commit follows it.

## M1 — Baseline verified, 2026-12-28

- [Production run](https://github.com/Nima-Aini/akmaofficial/actions/runs/44515561239) deployed #11 and #12. Historical tests: 62 unit, 46 PostgreSQL, build, migration checks and 22 responsive captures. Three live retail samples matched displayed prices and head metadata. Public health still returns healthy/database connected. No bank payment initiated.
- [Draft #13](https://github.com/Nima-Aini/akmaofficial/pull/13), branch feat/torob-product-api-v3, commit e16f959ebe72fc76749eb8f8e9b6cc76a164dd67, [CI](https://github.com/Nima-Aini/akmaofficial/actions/runs/46432310142) confirmed 70/70 unit and 51/51 PostgreSQL. Public GET /torob_api/v3/products returned 404. Keep activation separate.
- Blockers: no current server-side catalog, restore readiness, Nginx/PM2, clock or genuine Torob request/identity evidence. Follow ops/TOROB.md on #13. No merge, production change or paid transaction in this pass.
- Remaining: checkout result trusts query status and clears the active cart. Verify order ownership, payment and matching cart before showing success. Check retry and late payment handling. No commission ledger identified in this storefront.
- Next: add a server-backed receipt check and regression tests for forged URLs, wrong owner, stale receipts and separate carts.

## M2 — Receipt and order access (parent 947b96377ad6075ddcbf4c2733b576f3f105780c)

- Server checks owner, order, amount, attempt and payment reference. Cart clearing requires the originating session, mode and lines. Use account ID for assigned orders, preserving phone lookup for unassigned history.
- Added regression checks for owner, recipient, anonymous, wrong track, and cart changes. CI pending. Production and #13 unchanged.
- Next: run draft PR checks and inspect reconciliation failures.

## M3 — Payment recovery (M2 code 6fd3d2dd557c04859f67938aaf7e9966df1493cc)

- [M2 run](https://github.com/Nima-Aini/akmaofficial/actions/runs/52287981023) passed type checking, unit tests, PostgreSQL and build. Capture check in progress at checkpoint.
- Bank amount and reference are stored before order insertion. Retry uses persisted evidence. Late payments, missing references and amount conflicts require review. Untrusted cancellation cannot override review. Reject invalid line prices and hide internal checkout exceptions.
- Added an isolated PostgreSQL constraint failure and recovery test, delayed settlement test and mismatch replay checks. No real money or production data used.
- Next: verify [draft #14](https://github.com/Nima-Aini/akmaofficial/pull/14) CI, inspect failures and record the tested commit. M1 production blockers remain.
