export const TOROB_ORIGIN = "https://akmaofficial.ir";
export const TOROB_API_PATH = "/torob_api/v3/products";
export const TOROB_API_VERSION = "torob_api_v3";

export function torobAudience() {
  return process.env.TOROB_JWT_AUDIENCE?.trim() || new URL(TOROB_ORIGIN).host;
}

export function webhookReady() {
  return process.env.TOROB_WEBHOOK_ENABLED === "true" && Boolean(process.env.TOROB_WEBHOOK_TOKEN?.trim());
}

export type SaleMode = "retail" | "wholesale";
export type TorobPublication = {
  enabled: boolean;
  retail: boolean;
  wholesale: boolean;
  title?: string;
  description?: string;
  guarantee?: string;
  category?: string;
};

export const defaultTorobPublication: TorobPublication = { enabled: true, retail: true, wholesale: false };

export function sanitizeTorobPublication(value: unknown): TorobPublication {
  const raw = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const field = (key: string, max: number) =>
    typeof raw[key] === "string" ? Array.from(raw[key].trim()).slice(0, max).join("") || undefined : undefined;
  return {
    enabled: raw.enabled !== false,
    retail: raw.retail !== false,
    wholesale: raw.wholesale === true,
    title: field("title", 500),
    description: field("description", 500),
    guarantee: field("guarantee", 200),
    category: field("category", 200),
  };
}
