import { pool } from "@/db";
import { loadTorobCatalog } from "./catalog";
import { torobApiProduct } from "../torob-product";
import { webhookReady, type SaleMode } from "./config";

const MAX_ATTEMPTS = 8;
const BATCH_SIZE = 100;
const DISPATCH_INTERVAL_MS = 3100;
const LOCK_KEY = 441398;
const ENDPOINT = "https://api.torob.com/update/webhook/v1/";
type Item = { page_url: string; page_unique: string };
type Delivery = { state: "accepted" | "retry" | "failed"; error?: string; retryAfter?: number };
type Job = { product_id: number; mode: SaleMode; generation: string; attempts: number };

export async function sendTorobWebhook(items: Item[], token: string, transport = fetch): Promise<Delivery> {
  try {
    const domains = new Set(items.map(({ page_url }) => new URL(page_url).host));
    if (!items.length || items.length > BATCH_SIZE || domains.size !== 1) return { state: "failed", error: "invalid_batch" };
    const response = await transport(ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ items }),
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
      cache: "no-store",
    });
    if (response.status === 200) {
      const data = await response.json().catch(() => null);
      return data?.message === "success" ? { state: "accepted" } : { state: "retry", error: "invalid_acceptance" };
    }
    const code = `http_${response.status}`;
    if (response.status === 429) {
      const header = response.headers.get("retry-after");
      const seconds = header && /^\d+$/.test(header) ? Number(header) : NaN;
      const milliseconds = Number.isFinite(seconds) ? seconds * 1000 : header ? Date.parse(header) - Date.now() : 0;
      return { state: "retry", error: code, retryAfter: Math.min(86_400_000, Math.max(0, milliseconds || 0)) };
    }
    return { state: response.status >= 500 || response.status === 408 ? "retry" : "failed", error: code };
  } catch (error) {
    return { state: "retry", error: error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name) ? "timeout" : "network_error" };
  }
}

export async function dispatchTorobBatch(transport = fetch) {
  if (!pool || !webhookReady()) return 0;
  const token = process.env.TOROB_WEBHOOK_TOKEN!.trim();
  const client = await pool.connect();
  let acquired = false;
  let releaseError: Error | undefined;
  try {
    acquired = (await client.query<{ acquired: boolean }>("SELECT pg_try_advisory_lock($1::bigint) AS acquired", [LOCK_KEY])).rows[0]?.acquired ?? false;
    if (!acquired) return 0;
    const ready = await client.query("SELECT 1 FROM torob_status WHERE id = 1 AND api_enabled AND (next_dispatch_at IS NULL OR next_dispatch_at <= now())");
    if (!ready.rowCount || process.env.TOROB_API_ENABLED !== "true") return 0;
    const { rows: jobs } = await client.query<Job>(`
      WITH due AS (
        SELECT product_id, mode FROM torob_outbox
        WHERE state IN ('queued', 'retry', 'dispatching') AND next_attempt_at <= now()
        ORDER BY next_attempt_at, product_id, mode LIMIT $1 FOR UPDATE SKIP LOCKED
      )
      UPDATE torob_outbox AS job SET state = 'dispatching', next_attempt_at = now() + interval '1 minute'
      FROM due WHERE job.product_id = due.product_id AND job.mode = due.mode
      RETURNING job.product_id, job.mode, job.generation, job.attempts
    `, [BATCH_SIZE]);
    if (!jobs.length) return 0;
    const current = new Map((await loadTorobCatalog()).map((product) => [product.id, product]));
    const updates = jobs.flatMap((job) => {
      const product = current.get(job.product_id);
      const item = product && torobApiProduct(product, job.mode);
      return item ? [{ job, item: { page_url: item.page_url, page_unique: item.page_unique } }] : [];
    });
    const included = new Set(updates.map(({ job }) => job));
    for (const job of jobs) {
      if (included.has(job)) continue;
      await client.query(`UPDATE torob_outbox SET state = 'removed', changed_at = now()
        WHERE product_id = $1 AND mode = $2 AND generation = $3`, [job.product_id, job.mode, job.generation]);
    }
    if (!updates.length) return 0;
    // Persist the rate-limit reservation before dispatch, including across process restarts.
    await client.query("UPDATE torob_status SET next_dispatch_at = now() + $1 * interval '1 millisecond' WHERE id = 1", [DISPATCH_INTERVAL_MS]);
    const result = await sendTorobWebhook(updates.map(({ item }) => item), token, transport);
    if (result.state === "accepted") {
      await client.query("UPDATE torob_status SET last_accepted_at = now() WHERE id = 1");
    } else {
      console.warn("[torob] webhook batch response", { state: result.state, error: result.error, itemCount: updates.length });
    }
    if (result.retryAfter) {
      await client.query("UPDATE torob_status SET next_dispatch_at = greatest(next_dispatch_at, now() + $1 * interval '1 millisecond') WHERE id = 1", [result.retryAfter]);
    }
    for (const { job } of updates) {
      const attempts = job.attempts + 1;
      const state = result.state === "retry" && attempts >= MAX_ATTEMPTS ? "failed" : result.state;
      const delay = Math.max(result.retryAfter ?? 0, Math.min(3_600_000, 15_000 * 2 ** (attempts - 1)));
      await client.query(`UPDATE torob_outbox SET state = $4, attempts = $5, last_error = $6,
        next_attempt_at = now() + $7 * interval '1 millisecond', changed_at = now()
        WHERE product_id = $1 AND mode = $2 AND generation = $3`,
      [job.product_id, job.mode, job.generation, state, attempts, result.error ?? null, state === "retry" ? delay : 0]);
    }
    return updates.length;
  } finally {
    try {
      if (acquired) await client.query("SELECT pg_advisory_unlock($1::bigint)", [LOCK_KEY]);
    } catch (error) {
      releaseError = error instanceof Error ? error : new Error("Torob worker lost its database connection");
    } finally {
      client.release(releaseError);
    }
  }
}

let started = false;

export function startTorobWorker() {
  if (started || !pool || !webhookReady() || process.env.TOROB_API_ENABLED !== "true") return;
  started = true;
  let lastCleanup = 0;
  async function tick() {
    try {
      await dispatchTorobBatch();
      if (Date.now() - lastCleanup > 86_400_000) {
        await pool!.query("DELETE FROM torob_admin_audit WHERE created_at < now() - interval '180 days'");
        await pool!.query("DELETE FROM torob_outbox WHERE state = 'accepted' AND changed_at < now() - interval '90 days'");
        lastCleanup = Date.now();
      }
    } catch {
      console.error("[torob] webhook worker database error");
    } finally {
      setTimeout(tick, DISPATCH_INTERVAL_MS).unref();
    }
  }
  setTimeout(tick, DISPATCH_INTERVAL_MS).unref();
}
