# New checkouts only

Never backfill recovery_v1. Only the new checkout writer sets it. Unmarked intent sessions can return normally while pending and unexpired. No legacy order replay, refunds, historical canaries or manual repair.

Before merge (main auto-deploys), verify the running SHA, both merchant bindings, callback URLs and current gateway response contracts. Confirm free space and a fresh checksum-verified dump with isolated restore, and retain the prior build and environment. Run ops/payment-audit.sql read-only with ON_ERROR_STOP. Abort for any duplicate paid reference or intent groups, pending direct-order flows, unbounded locks or unavailable rollback. Rehearse migrations against the restored copy.

Drain legacy reconciliation processes before switching. Keep callbacks available on the current release and allow in-flight sessions to finish. Do not cut over if the deployment cannot preserve callbacks. Apply additive migrations first. Confirm the new column has no default and no historical enrollment. Never restart an unscoped dispatcher against production. The new dispatcher in default mode checks only enrolled intents.

Verify the production account, release and node paths, environment, tsx and RAM before using the example systemd units. Preview with node --import tsx scripts/reconcile-payments.mjs without --apply. Set AKMA_INTENT_WORKER=active and AKMA_PAYMENT_BATCH=1 for both services during coordinated handoff, drain dispatcher checks and start akma-reconcile.timer. Check two cycles of payment_worker_health, errors, payment_check_events and new order linkage. Never initiate a real charge for validation.

For rollback stop the timer, drain checks and preserve the database and evidence. Keep callback service available. Restore the prior application build with its unscoped dispatcher disabled. Do not restore an old dump over live payments. Verify readiness and payment callbacks before resuming checkout.
