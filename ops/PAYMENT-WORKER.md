# Controlled rollout

Keep units uninstalled pending production preflight. Confirm deployed SHA, tested backup restore, provider contracts, merchant binding, available RAM and the production account, node, environment file and release symlink paths. Unit values are examples. Check tsx resolves in the production release. Apply additive migration first.

Run node --import tsx scripts/reconcile-payments.mjs without --apply for a read-only candidate count. Review ops/payment-audit.sql separately. The existing SMS dispatcher retains its previous intent loop until AKMA_INTENT_WORKER=dry-run or active is explicitly propagated to it. Do not pause it for an extended dry run. The separate legacy order switch is unchanged.

After approval set AKMA_INTENT_WORKER=active and AKMA_PAYMENT_BATCH=1 for both services, drain old dispatcher invocations, run a single --apply batch, inspect payment_check_events, order and outbox uniqueness, provider response and payment_worker_health. Only then install both reviewed units under /etc/systemd/system, daemon-reload and enable --now akma-reconcile.timer. Check two cycles and repeat after reboot. Default batch 3, serial concurrency. Watch oldest pending rows and overdue checks, and monitor process memory before increasing.

Rollback by disabling and stopping the timer, letting the active batch finish, restoring previous release and dispatcher environment. Retain all tables and evidence. Do not replay old charges. A claimed event without finished timestamp indicates interrupted work. Inspect actual order linkage before retry.

## Historical canary

Before migration run ops/payment-audit.sql with psql ON_ERROR_STOP enabled. Stop for any duplicate paid reference or intent groups. Do not edit historical rows to clear an index failure.

After migration, keep the timer stopped. The CLI preview uses a read-only transaction and returns only internal attempt IDs, provider, status and expiry for the bounded batch. Keep these operational IDs private. Compare the chosen record with the administrator ledger and the provider account. Preview again with node --import tsx scripts/reconcile-payments.mjs --attempt-id=123 (replace 123 with the reviewed internal attempt ID). No candidate means stop. No selection falls back to another record when an ID is supplied.

After approval, with AKMA_INTENT_WORKER=active, repeat the exact targeted command with --apply. This requests fresh verification even for a saved finalization failure. Confirm the linked order, the single notification and the event history. Nonzero exit means inspect before any retry. An already recovered, locked, ineligible or deferred record will not be substituted. Without an ID --apply processes the scheduled batch, so never use that form for a targeted recovery.
