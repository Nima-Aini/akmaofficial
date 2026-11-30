import type { ProductRow } from "@/db/schema";
import { torobApiProduct } from "../torob-product";
import { TOROB_API_VERSION, TOROB_ORIGIN } from "./config";

const PAGE_SIZE = 100;
type DateSort = "date_added_desc" | "date_updated_desc";
type Lookup = { kind: "page_urls" | "page_uniques"; values: string[] };
type Query = Lookup | { kind: "page"; page: number; sort: DateSort } | { kind: "cursor"; cursor?: string };
const invalid = (message: string) => new Error(message);

export function parseTorobQuery(input: unknown): Query {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid("Invalid JSON request");
  const body = input as Record<string, unknown>;
  const keys = Object.keys(body);
  for (const kind of ["page_urls", "page_uniques"] as const) {
    if (!(kind in body)) continue;
    const values = body[kind];
    if (keys.length !== 1 || !Array.isArray(values) || values.length === 0 ||
        !values.every((v) => typeof v === "string" && v.trim() === v && v.length > 0 && v.length <= (kind === "page_urls" ? 1500 : 200))) {
      throw invalid(`Invalid ${kind}`);
    }
    if (kind === "page_urls" && !values.every((v) => {
      try { return ["https:", "http:"].includes(new URL(v).protocol); } catch { return false; }
    })) throw invalid("Invalid page_urls");
    return { kind, values };
  }
  if (!("sort" in body)) throw invalid("sort parameter is not provided");
  if (body.sort === "product_id_desc") {
    if (keys.some((key) => key !== "sort" && key !== "cursor") ||
        ("cursor" in body && (typeof body.cursor !== "string" || !/^[1-9]\d{0,9}:[01]$/.test(body.cursor)))) {
      throw invalid("Invalid cursor parameters");
    }
    return { kind: "cursor", cursor: body.cursor as string | undefined };
  }
  if (body.sort !== "date_added_desc" && body.sort !== "date_updated_desc") throw invalid("Invalid sort parameter");
  if (keys.length !== 2 || typeof body.page !== "number" || !Number.isSafeInteger(body.page) || body.page < 1) throw invalid("Invalid page parameters");
  return { kind: "page", page: body.page, sort: body.sort };
}

export function productUrlKey(value: string) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.host !== new URL(TOROB_ORIGIN).host || url.username || url.password) return null;
    const match = /^\/products\/([^/]+)\/?$/.exec(url.pathname);
    const mode = url.searchParams.get("mode");
    if (!match || (mode !== null && mode !== "retail" && mode !== "wholesale") || url.searchParams.getAll("mode").length > 1) return null;
    return { slug: decodeURIComponent(match[1]), mode };
  } catch { return null; }
}

export function torobResponse(query: Query, rows: ProductRow[], aliases: Map<string, number> = new Map()) {
  const listings = rows.flatMap((row) => (["retail", "wholesale"] as const).flatMap((mode, rank) => {
    const item = torobApiProduct(row, mode);
    return item ? [{ id: row.id, rank, mode, slug: row.slug, item, added: row.createdAt.getTime(), updated: (row.updatedAt ?? row.createdAt).getTime() }] : [];
  }));
  const idOrder = (a: typeof listings[number], b: typeof listings[number]) => b.id - a.id || b.rank - a.rank;
  if (query.kind === "page") {
    const field = query.sort === "date_added_desc" ? "added" : "updated";
    listings.sort((a, b) => b[field] - a[field] || idOrder(a, b));
    return {
      api_version: TOROB_API_VERSION, current_page: query.page,
      total: listings.length, max_pages: Math.ceil(listings.length / PAGE_SIZE), next_cursor: null,
      products: listings.slice((query.page - 1) * PAGE_SIZE, query.page * PAGE_SIZE).map(({ item }) => item),
    };
  }
  if (query.kind === "cursor") {
    const [id, rank] = query.cursor ? query.cursor.split(":").map(Number) : [Infinity, 0];
    const page = listings.sort(idOrder).filter((row) => row.id < id || (row.id === id && row.rank < rank)).slice(0, PAGE_SIZE + 1);
    const last = page[PAGE_SIZE - 1];
    return {
      api_version: TOROB_API_VERSION, total: null, max_pages: null,
      next_cursor: page.length > PAGE_SIZE ? `${last.id}:${last.rank}` : null,
      products: page.slice(0, PAGE_SIZE).map(({ item }) => item),
    };
  }
  const byId = new Map(listings.map(({ item }) => [item.page_unique, item]));
  const bySlug = new Map(rows.map(({ slug, id }) => [slug.toLowerCase(), id]));
  const byProductId = new Map(rows.map((row) => [row.id, row]));
  const selected = new Map<string, NonNullable<ReturnType<typeof torobApiProduct>>>();
  for (const value of query.values) {
    let item = byId.get(value);
    if (query.kind === "page_urls") {
      item = undefined;
      const key = productUrlKey(value);
      if (key) {
        const id = bySlug.get(key.slug.toLowerCase()) ?? aliases.get(key.slug) ??
          (/^[1-9]\d*$/.test(key.slug) ? Number(key.slug) : undefined);
        const row = id ? byProductId.get(id) : undefined;
        const useWholesale = key.mode === "wholesale" || (!key.mode && row && !row.isRetail && row.isWholesale);
        item = useWholesale ? byId.get(`${id}_wholesale`) : byId.get(String(id));
      }
    }
    if (item) selected.set(item.page_unique, item);
  }
  return {
    api_version: TOROB_API_VERSION, current_page: 1, total: selected.size,
    max_pages: 1, next_cursor: null, products: [...selected.values()],
  };
}
