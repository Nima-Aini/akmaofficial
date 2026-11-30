import type { ProductRow } from "@/db/schema";
import { getProductImages } from "./product-media";
import { calculateProductPricing, getWholesalePackConfig, hasPositiveProductPrice, isPositiveSafeInteger } from "./pricing";
import { defaultTorobPublication, TOROB_ORIGIN, type SaleMode } from "./torob/config";

export function torobIdentity(id: number, mode: SaleMode) {
  return mode === "retail" ? String(id) : `${id}_wholesale`;
}

export function torobProductUrl(slug: string, mode: SaleMode) {
  return `${TOROB_ORIGIN}/products/${encodeURIComponent(slug)}?mode=${mode}`;
}

function limit(value: string, length: number) {
  return Array.from(value).slice(0, length).join("");
}

function publicImage(path: string) {
  try {
    const url = new URL(path, TOROB_ORIGIN);
    if (url.protocol === "https:" && !url.username && !url.password && url.href.length <= 1000) return url.href;
  } catch {}
  return null;
}

export function storefrontOffer(product: ProductRow, mode: SaleMode) {
  const pack = getWholesalePackConfig(product);
  const quantity = mode === "wholesale" ? pack.minimumPackCount : 1;
  const pricing = calculateProductPricing(product, quantity, mode);
  const price = hasPositiveProductPrice(pricing) ? pricing.lineTotal : 0;
  const validPack = mode === "retail" || product.wholesalePackSize == null || pack.configured;
  return {
    pack, quantity, price,
    available: product.active && (mode === "retail" ? product.isRetail : product.isWholesale) && product.inStock && validPack && price > 0,
  };
}

export function productListing(product: ProductRow, mode: SaleMode) {
  if (!product.active || !(mode === "retail" ? product.isRetail : product.isWholesale)) return null;
  const publication = product.torobPublication ?? defaultTorobPublication;
  const { price, available, pack, quantity } = storefrontOffer(product, mode);
  const hasModeImage = mode === "retail"
    ? Boolean(product.retailImages?.length || product.images?.length)
    : Boolean(product.wholesaleImages?.length);
  const sources = hasModeImage ? getProductImages(product, mode).map(publicImage) : [];
  const images = sources[0] ? [...new Set(sources.filter((x): x is string => Boolean(x)))] : [];
  const url = torobProductUrl(product.slug, mode);
  const name = publication.title || product.name;
  const suffix = mode === "wholesale" ? ` (${quantity} بسته، هر بسته ${pack.unitsPerPack} عدد)` : "";
  const oldPrice = mode === "retail" && isPositiveSafeInteger(product.retailOldPrice) && product.retailOldPrice > price && price > 0
    ? product.retailOldPrice : null;
  return {
    id: torobIdentity(product.id, mode), url, price, available, oldPrice, images,
    image: images[0], mode, quantity, unitsPerPack: pack.unitsPerPack,
    name: limit(name, 500 - suffix.length) + suffix,
    guarantee: publication.guarantee,
    eligible: publication.enabled && publication[mode] && images.length > 0 &&
      url.length <= 1500 && (mode === "retail" || pack.configured),
    category: limit(publication.category || product.categoryLabel || "", 200),
    description: limit(publication.description || product.subtitle || product.description || "", 500),
  };
}

export function retailProductListing(product: ProductRow) {
  const listing = productListing(product, "retail");
  return listing?.eligible ? listing : null;
}

export function torobMeta(listing: NonNullable<ReturnType<typeof productListing>>) {
  return {
    product_id: listing.id,
    product_name: listing.name,
    product_price: String(listing.price),
    product_old_price: String(listing.oldPrice ?? listing.price),
    availability: listing.available ? "instock" : "outofstock",
    ...(listing.guarantee ? { guarantee: listing.guarantee } : {}),
  };
}

export function productStructuredData(product: ProductRow, mode: SaleMode) {
  const listing = productListing(product, mode);
  if (!listing) return null;
  const images = listing.images.length ? listing.images : getProductImages(product, mode).map(publicImage).filter(Boolean);
  const price = listing.price * 10;
  return {
    "@context": "https://schema.org",
    "@type": "Product",
    name: product.name,
    description: product.description || product.subtitle,
    image: images,
    sku: listing.id,
    url: listing.url,
    offers: {
      "@type": "Offer",
      url: listing.url,
      ...(Number.isSafeInteger(price) && price > 0 ? { price, priceCurrency: "IRR" } : {}),
      availability: listing.available ? "https://schema.org/InStock" : "https://schema.org/OutOfStock",
    },
  };
}

export function torobApiProduct(product: ProductRow, mode: SaleMode) {
  const listing = productListing(product, mode);
  if (!listing?.eligible) return null;
  return {
    page_unique: listing.id,
    page_url: listing.url,
    title: listing.name,
    current_price: listing.available ? listing.price : 0,
    ...(listing.available && listing.oldPrice ? { old_price: listing.oldPrice } : {}),
    availability: listing.available,
    ...(listing.category ? { category_name: listing.category } : {}),
    image_links: listing.images,
    spec: mode === "wholesale" ? { "تعداد بسته": listing.quantity, "تعداد در هر بسته": listing.unitsPerPack } : {},
    ...(listing.guarantee ? { guarantee: listing.guarantee } : {}),
    ...(listing.description ? { short_desc: listing.description } : {}),
    date_added: product.createdAt.toISOString(),
    date_updated: (product.updatedAt ?? product.createdAt).toISOString(),
  };
}
