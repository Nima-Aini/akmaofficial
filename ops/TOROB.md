# AKMA Official — Torob Product API v3

Shop instance 441398. Implementation contract pinned to Torob-Sync revision
[`5d301d33abc1ae58fc8a37227c87a5bdb1173aac`](https://github.com/torob/Torob-Sync/tree/5d301d33abc1ae58fc8a37227c87a5bdb1173aac).

## Activation

1. Confirm the running AKMA release, PostgreSQL backup and restore readiness, crawler request logs, and production NTP. Audit previously submitted URLs and identities with Torob. Existing retail identifiers remain the numeric product IDs. Wholesale defaults to excluded and uses a distinct identifier when enabled.
2. Deploy through the existing AKMA workflow. The additive migration adds product flags and a modification timestamp, a persistent outbox, legacy slug aliases, health indicators, and admin audit records.
3. Set `TOROB_API_ENABLED=true` and `TOROB_JWT_AUDIENCE=akmaofficial.ir` in the protected AKMA environment file. Restart only the `akmaofficial` process. An unsigned JSON POST should return HTTP 401. The API route is `https://akmaofficial.ir/torob_api/v3/products`.
4. Ask Torob to enable Product API v3 and verify an authenticated request. Check the timestamp fields in «اتصال به ترب». Compare the API, raw HTML and checkout prices for every eligible product before enabling wholesale listings.
5. Obtain the separate Product Webhook token from Torob support. Set `TOROB_WEBHOOK_TOKEN` in the protected environment file and `TOROB_WEBHOOK_ENABLED=true` after authorization. Restart only `akmaofficial`. Its Node worker shares the AKMA process. Manually queue eligible products from the admin panel when Torob confirms readiness.
6. Keep the webhook disabled without its token. A webhook acceptance queues work at Torob. Publication or removal requires confirmation from Torob. An excluded or deleted item returns an empty API result on an identity lookup. The admin panel records removal for follow-up.

API prices use Toman. An unavailable API item has Boolean `false` and a price of `0`. The storefront can show its last configured selling price while disabled. JSON-LD prices use IRR. The wholesale displayed purchase amount is the total at the configured minimum package count, including the applicable pricing tier.

The worker sends at most 100 products per request. The shared dispatch interval is at least 3.1 seconds. PostgreSQL serializes dispatchers and retains unfinished jobs across restarts. Failed events appear in the panel and can be retried there. Accepted rows are retained for 90 days and admin operation records for 180 days. Rollback follows [AKMA's existing release procedure](README.md). Disable the webhook before an integration rollback and preserve the additive tables.
