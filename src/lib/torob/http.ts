import { pool } from "@/db";
import { loadTorobCatalog } from "./catalog";
import { parseTorobQuery, productUrlKey, torobResponse } from "./api";
import { verifyTorobJwt } from "./auth";
import { TOROB_ORIGIN, torobAudience } from "./config";

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });

async function readJson(req: Request) {
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") throw new Error();
  const reader = req.body?.getReader();
  if (!reader) throw new Error();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 256_000) {
        await reader.cancel();
        throw new Error();
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function handleTorobRequest(req: Request, verify = verifyTorobJwt) {
  if (process.env.TOROB_API_ENABLED !== "true" || !pool || torobAudience() !== new URL(TOROB_ORIGIN).host) {
    return json({ error: "Service unavailable" }, 503);
  }
  if (!verify(req.headers)) return json({ error: "Unauthorized" }, 401);
  try {
    const status = await pool.query("SELECT api_enabled FROM torob_status WHERE id = 1");
    if (status.rows[0]?.api_enabled !== true) return json({ error: "Service unavailable" }, 503);
    await pool.query("UPDATE torob_status SET last_authenticated_at = now() WHERE id = 1");
    let query: ReturnType<typeof parseTorobQuery>;
    try {
      query = parseTorobQuery(await readJson(req).catch(() => null));
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "Invalid request" }, 400);
    }
    const aliases = new Map<string, number>();
    if (query.kind === "page_urls") {
      const slugs = query.values.flatMap((url) => {
        const key = productUrlKey(url);
        return key ? [key.slug] : [];
      });
      const { rows } = await pool.query<{ slug: string; product_id: number }>(
        "SELECT slug, min(product_id) AS product_id FROM torob_slug_history WHERE slug = ANY($1) GROUP BY slug HAVING count(*) = 1", [slugs],
      );
      for (const row of rows) aliases.set(row.slug, row.product_id);
    }
    const body = torobResponse(query, await loadTorobCatalog(), aliases);
    await pool.query("UPDATE torob_status SET last_response_at = now() WHERE id = 1");
    return json(body);
  } catch {
    console.error("[torob] Product API database or mapping error");
    return json({ error: "Service unavailable" }, 503);
  }
}
