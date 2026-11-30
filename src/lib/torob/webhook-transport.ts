export const TOROB_WEBHOOK_BATCH_SIZE = 100;

const endpoint = "https://api.torob.com/update/webhook/v1/";
type Item = { page_url: string; page_unique: string };
type Delivery = { state: "accepted" | "retry" | "failed"; error?: string; retryAfter?: number };

export async function sendTorobWebhook(items: Item[], token: string, transport = fetch): Promise<Delivery> {
  try {
    const domains = new Set(items.map(({ page_url }) => new URL(page_url).host));
    if (!items.length || items.length > TOROB_WEBHOOK_BATCH_SIZE || domains.size !== 1) return { state: "failed", error: "invalid_batch" };
    const response = await transport(endpoint, {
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
