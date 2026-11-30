import { pool } from "@/db";
import { getAdminUsername } from "@/lib/auth";
import { loadTorobCatalog } from "@/lib/torob/catalog";
import { productListing, productStructuredData, storefrontOffer, torobApiProduct, torobMeta } from "@/lib/torob-product";
import { parseTorobQuery, torobResponse } from "@/lib/torob/api";
import { TOROB_API_PATH, TOROB_API_VERSION, TOROB_ORIGIN, torobAudience, webhookReady, type SaleMode } from "@/lib/torob/config";
import { inspectProductHtml } from "@/lib/torob/html";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const pageSize = 20;
const modes = ["retail", "wholesale"] as const;
const pending = new Set(["queued", "dispatching", "retry"]);
const error = (message: string, status: number) => Response.json({ error: message }, { status, headers: { "Cache-Control": "private, no-store" } });
const json = (body: unknown) => Response.json(body, { headers: { "Cache-Control": "private, no-store" } });

type Job = { product_id: number; mode: SaleMode; state: string; changed_at: Date; next_attempt_at: Date; last_error: string | null };
type Status = { api_enabled: boolean; last_authenticated_at: Date | null; last_response_at: Date | null; last_accepted_at: Date | null };

async function loadListings() {
  const [products, { rows: jobs }] = await Promise.all([
    loadTorobCatalog(),
    pool!.query<Job>("SELECT product_id, mode, state, changed_at, next_attempt_at, last_error FROM torob_outbox"),
  ]);
  const byKey = new Map(jobs.map((job) => [`${job.product_id}:${job.mode}`, job]));
  const rows = products.flatMap((product) => modes.flatMap((mode) => {
    if (!(mode === "retail" ? product.isRetail : product.isWholesale)) return [];
    const listing = productListing(product, mode);
    const offer = storefrontOffer(product, mode);
    const job = byKey.get(`${product.id}:${mode}`);
    return [{
      product, mode, listing, offer, job, key: `${product.id}:${mode}`,
      eligible: Boolean(listing?.eligible),
    }];
  }));
  return { products, rows, jobs };
}

export async function GET(req: Request) {
  if (!(await getAdminUsername())) return error("ابتدا وارد پنل مدیریت شوید.", 401);
  if (!pool) return error("اتصال پایگاه داده برقرار نیست.", 503);
  try {
    const { searchParams: params } = new URL(req.url);
    const { products, rows, jobs } = await loadListings();
    const selected = params.get("item");
    if (selected) {
      const row = rows.find(({ key }) => key === selected);
      if (!row) return error("محصول یافت نشد.", 404);
      const { product, mode, listing, offer, job } = row;
      const api = torobApiProduct(product, mode);
      const metadata = listing?.eligible ? { ...torobMeta(listing), "og:image": listing.image } : null;
      const structuredData = productStructuredData(product, mode);
      const issues: string[] = [];
      if (!product.active) issues.push("محصول غیرفعال است.");
      if (!offer.price) issues.push("قیمت خرید معتبر نیست.");
      if (product.inStock && !offer.available && product.active) issues.push("موجودی ثبت شده است. شرایط خرید این حالت را بررسی کنید.");
      if (!listing?.image && product.active) issues.push("تصویر عمومی معتبر برای این نوع فروش ثبت نشده است.");
      if (mode === "wholesale" && !offer.pack.configured) issues.push("برای خروجی عمده، تعداد واحد در هر بسته را ثبت کنید.");
      if (job?.state === "removed") issues.push("برای بررسی حذف نمایش در ترب با پشتیبانی ترب هماهنگ کنید.");
      const check = params.get("check");
      let http: unknown = null;
      if (check === "html" && listing && metadata) {
        try {
          const response = await fetch(listing.url, { cache: "no-store", redirect: "manual", signal: AbortSignal.timeout(8_000) });
          if (!response.ok) http = { status: response.status };
          else {
            const result = inspectProductHtml(await response.text(), metadata);
            http = { status: response.status, ...result };
            if (result.mismatches.length || result.canonical !== listing.url ||
                JSON.stringify(result.structuredProducts[0]?.offers) !== JSON.stringify(structuredData?.offers) ||
                result.structuredProducts.length !== 1) issues.push("HTML عمومی با اطلاعات مورد انتظار مغایرت دارد.");
          }
        } catch { issues.push("صفحهٔ عمومی در مهلت بررسی پاسخ نداد."); }
      }
      if (check === "images" && listing) {
        http = await Promise.all(listing.images.map(async (image) => {
          // Only contact our own origin from the server. Admins can open third-party images directly.
          if (new URL(image).origin !== TOROB_ORIGIN) return { image, result: "بررسی دستی تصویر بیرونی" };
          try {
            const response = await fetch(image, { method: "HEAD", redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(8_000) });
            return { image, status: response.status, valid: response.ok && /^image\//i.test(response.headers.get("content-type") || "") };
          } catch { return { image, valid: false }; }
        }));
      }
      return json({
        name: product.name, id: product.id, mode, databaseAvailability: product.inStock,
        actualPrice: offer.price, available: offer.available, url: listing?.url, image: listing?.image,
        metadata, structuredData, api, job, issues, http,
      });
    }
    if (params.get("check") === "api") {
      const response = torobResponse(parseTorobQuery({ page: 1, sort: "date_updated_desc" }), products);
      const valid = response.products.every((item) => typeof item.availability === "boolean" &&
        Number.isSafeInteger(item.current_price) && (item.availability ? item.current_price > 0 : item.current_price === 0) &&
        item.image_links.length > 0 && Boolean(item.spec));
      return json({ valid, response });
    }
    const { rows: [status] } = await pool.query<Status>("SELECT * FROM torob_status WHERE id = 1");
    const search = params.get("q")?.trim().toLocaleLowerCase("fa") ?? "";
    const filter = params.get("filter");
    const filtered = rows.filter((row) => {
      if (search && ![row.product.name, row.listing?.name, row.listing?.id, row.product.slug].some((value) => value?.toLocaleLowerCase("fa").includes(search))) return false;
      switch (filter) {
        case "retail": case "wholesale": return row.mode === filter;
        case "available": return row.offer.available;
        case "unavailable": return !row.offer.available;
        case "included": return row.eligible;
        case "excluded": return !row.eligible;
        case "failed": return row.job?.state === "failed" || row.job?.state === "removed";
        case "pending": return !!row.job && pending.has(row.job.state);
        default: return true;
      }
    });
    const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
    const page = Math.max(1, Math.min(pageCount, Math.floor(Number(params.get("page")) || 1)));
    const eligible = rows.filter((row) => row.eligible);
    return json({
      endpoint: TOROB_ORIGIN + TOROB_API_PATH, version: TOROB_API_VERSION,
      envEnabled: process.env.TOROB_API_ENABLED === "true",
      apiEnabled: status.api_enabled,
      jwtReady: torobAudience() === new URL(TOROB_ORIGIN).host,
      webhookReady: webhookReady(),
      lastAuth: status.last_authenticated_at, lastResponse: status.last_response_at, lastAccepted: status.last_accepted_at,
      counts: {
        eligible: eligible.length, available: eligible.filter((row) => row.offer.available).length,
        unavailable: eligible.filter((row) => !row.offer.available).length, excluded: rows.length - eligible.length,
        pending: jobs.filter((job) => pending.has(job.state)).length,
        failed: jobs.filter((job) => job.state === "failed").length,
        removed: jobs.filter((job) => job.state === "removed").length,
      },
      problems: filter === "failed" ? jobs.filter((job) => job.state === "removed" || job.state === "failed").slice(0, 100) : [],
      page, pageCount,
      items: filtered.slice((page - 1) * pageSize, page * pageSize).map(({ product, mode, listing, offer, eligible, key, job }) => ({
        key, id: listing?.id ?? (mode === "retail" ? String(product.id) : `${product.id}_wholesale`),
        name: listing?.name || product.name, mode, image: listing?.image, url: listing?.url, price: offer.price,
        oldPrice: listing?.oldPrice, available: offer.available, eligible, updatedAt: product.updatedAt, job,
      })),
    });
  } catch {
    console.error("[torob] Admin diagnostics could not be loaded");
    return error("خطا در دریافت اطلاعات اتصال ترب.", 503);
  }
}

export async function POST(req: Request) {
  const actor = await getAdminUsername();
  if (!actor) return error("ابتدا وارد پنل مدیریت شوید.", 401);
  if (!pool) return error("اتصال پایگاه داده برقرار نیست.", 503);
  if (req.headers.get("sec-fetch-site") === "cross-site" || !req.headers.get("content-type")?.startsWith("application/json")) return error("درخواست نامعتبر است.", 400);
  const body = await req.json().catch(() => null);
  const actions = ["publish", "exclude", "queue", "queue-all", "retry", "api-enable", "api-disable"];
  if (!body || !actions.includes(body.action) || body.confirmed !== true) return error("تأیید عملیات لازم است.", 400);
  const { action } = body as { action: string };
  const keys: string[] = Array.isArray(body.keys) ? [...new Set<string>(body.keys)] : [];
  if (keys.length > 1000 || keys.some((key) => typeof key !== "string" ||
      !/^[1-9]\d{0,9}:(retail|wholesale)$/.test(key) || Number(key.split(":")[0]) > 2147483647)) {
    return error("شناسهٔ محصول نامعتبر است.", 400);
  }
  if (["publish", "exclude", "queue"].includes(action) && !keys.length) return error("حداقل یک محصول را انتخاب کنید.", 400);
  const client = await pool.connect();
  try {
    let affected = 0;
    await client.query("BEGIN");
    if (action === "api-enable" || action === "api-disable") {
      affected = (await client.query("UPDATE torob_status SET api_enabled = $1 WHERE id = 1", [action === "api-enable"])).rowCount ?? 0;
    } else if (action === "retry") {
      affected = (await client.query(`UPDATE torob_outbox SET state = 'queued', attempts = 0,
        next_attempt_at = now(), changed_at = now(), generation = generation + 1, last_error = NULL WHERE state = 'failed'`)).rowCount ?? 0;
    } else if (action === "publish" || action === "exclude") {
      const publish = action === "publish";
      const ids = [...new Set(keys.map((key) => Number(key.split(":")[0])))].sort((a, b) => a - b);
      const selected = new Set(keys);
      for (const id of ids) {
        const retail = selected.has(`${id}:retail`);
        const wholesale = selected.has(`${id}:wholesale`);
        affected += (await client.query(`UPDATE products SET torob_publication = torob_publication
          || CASE WHEN $2::boolean THEN jsonb_build_object('enabled', true) ELSE '{}'::jsonb END
          || CASE WHEN $3::boolean THEN jsonb_build_object('retail', $2::boolean) ELSE '{}'::jsonb END
          || CASE WHEN $4::boolean THEN jsonb_build_object('wholesale', $2::boolean) ELSE '{}'::jsonb END
          WHERE id = $1`, [id, publish, retail, wholesale])).rowCount ?? 0;
      }
    } else {
      // Lock products before their outbox rows, in the same order as the product trigger.
      const { rows } = await client.query<{ id: number; slug: string; retail: boolean; wholesale: boolean }>(`
        SELECT p.id, p.slug, akma_torob_selected(p, 'retail') AS retail, akma_torob_selected(p, 'wholesale') AS wholesale
        FROM products p WHERE active AND ($1::boolean OR p.id = ANY($2::int[]))
        ORDER BY p.id FOR UPDATE`, [action === "queue-all", keys.map((key) => Number(key.split(":")[0]))]);
      const selected = new Set(keys);
      for (const row of rows) {
        for (const mode of modes) {
          if (!row[mode] || (action === "queue" && !selected.has(`${row.id}:${mode}`))) continue;
          await client.query("SELECT akma_torob_stage($1, $2, $3, 'queued')", [row.id, mode, row.slug]);
          affected++;
        }
      }
    }
    await client.query("INSERT INTO torob_admin_audit (actor, action, details) VALUES ($1, $2, $3)", [actor, action, { keys, affected }]);
    await client.query("COMMIT");
    return json({ affected });
  } catch {
    await client.query("ROLLBACK");
    console.error("[torob] Admin operation failed");
    return error("عملیات انجام نشد.", 500);
  } finally { client.release(); }
}
