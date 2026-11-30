import Link from "next/link";
import type { Metadata } from "next";
import { notFound, permanentRedirect, redirect } from "next/navigation";
import {
  ArrowLeft,
  BadgeCheck,
  Box,
  ChevronLeft,
  CircleCheck,
  Home,
  PackageCheck,
  PackageX,
  Phone,
  Truck,
} from "lucide-react";
import { getActiveProducts, getProductBySlug, getSettings } from "@/lib/store";
import { DEFAULT_CONTACT, type ContactSettings } from "@/lib/defaults";
import { ProductCard } from "@/components/product-card";
import { AddToCartButton } from "@/components/add-to-cart-button";
import { Reveal } from "@/components/effects";
import { formatPrice, telHref, toFa } from "@/lib/format";
import { ProductGallery } from "@/components/product-gallery";
import { ProductModeProvider } from "@/context/product-mode-context";
import { getProductImages } from "@/lib/product-media";
import { RichText } from "@/components/rich-text";
import { WholesaleOnly } from "@/components/wholesale-only";
import { productListing, productStructuredData, storefrontOffer, torobMeta, torobProductUrl } from "@/lib/torob-product";
import { TOROB_ORIGIN, type SaleMode } from "@/lib/torob/config";
import type { ProductRow } from "@/db/schema";
import { pool } from "@/db";

type ProductPageProps = {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ mode?: string }>;
};

function resolveMode(product: ProductRow, requestedMode?: string): SaleMode {
  if (requestedMode === "wholesale" && product.isWholesale) return "wholesale";
  return product.isRetail ? "retail" : "wholesale";
}

export async function generateMetadata({ params, searchParams }: ProductPageProps): Promise<Metadata> {
  const { slug } = await params;
  const product = await getProductBySlug(slug);
  if (!product || !product.active) return {};

  const mode = resolveMode(product, (await searchParams).mode);
  const listing = productListing(product, mode);
  const image = listing?.image ?? new URL(getProductImages(product, mode)[0], TOROB_ORIGIN).href;
  const canonical = torobProductUrl(product.slug, mode);

  return {
    title: `${product.name} | آکما`,
    description: product.subtitle || product.description.slice(0, 160),
    alternates: { canonical },
    robots: mode === "retail" || listing?.eligible ? undefined : { index: false, follow: true },
    openGraph: {
      type: "website",
      title: product.name,
      description: product.subtitle || product.description.slice(0, 160),
      url: canonical,
      images: [{ url: image, alt: product.name }],
    },
    other: listing?.eligible ? torobMeta(listing) : {},
  };
}

export default async function ProductPage({
  params,
  searchParams,
}: ProductPageProps) {
  const { slug } = await params;
  const requestedMode = (await searchParams).mode;
  const [product, s, all] = await Promise.all([
    getProductBySlug(slug),
    getSettings(),
    getActiveProducts(),
  ]);
  if (!product && pool) {
    const { rows } = await pool.query<{ slug: string; is_retail: boolean; is_wholesale: boolean }>(`
      SELECT p.slug, p.is_retail, p.is_wholesale FROM products p
      WHERE p.active AND p.id = (
        SELECT min(product_id) FROM torob_slug_history WHERE slug = $1 HAVING count(*) = 1
      )`, [slug]);
    const alias = rows[0];
    if (alias && (alias.is_retail || alias.is_wholesale)) {
      const aliasMode = (requestedMode === "wholesale" && alias.is_wholesale) || !alias.is_retail ? "wholesale" : "retail";
      permanentRedirect(`/products/${encodeURIComponent(alias.slug)}?mode=${aliasMode}`);
    }
  }
  if (!product || !product.active) notFound();
  if (!product.isRetail && !product.isWholesale) notFound();
  const mode = resolveMode(product, requestedMode);
  if ((requestedMode === "wholesale" && mode !== "wholesale") ||
      (requestedMode !== "wholesale" && mode !== "retail")) {
    redirect(`/products/${encodeURIComponent(product.slug)}?mode=${mode}`);
  }
  const structuredData = productStructuredData(product, mode);
  const offer = storefrontOffer(product, mode);

  const contact = { ...DEFAULT_CONTACT, ...(s.contact as Partial<ContactSettings>) };
  const phone = contact.phones[0] ?? "09033253065";
  const related = all
    .filter((p) => p.id !== product.id && p.category === product.category && (mode === "retail" ? p.isRetail : p.isWholesale))
    .slice(0, 3);
  const relatedFinal =
    related.length > 0 ? related : all.filter((p) => p.id !== product.id && (mode === "retail" ? p.isRetail : p.isWholesale)).slice(0, 3);

  const paragraphs = product.description
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  return (
    <div className="product-detail mx-auto max-w-7xl px-5 py-10 lg:px-8">
      <noscript><style>{".product-detail .reveal{opacity:1;transform:none}"}</style></noscript>
      {structuredData && <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData).replace(/</g, "\\u003c") }} />}
      {/* breadcrumb */}
      <nav className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
        <Link href="/" className="flex items-center gap-1 transition-colors hover:text-accent">
          <Home size={13} /> خانه
        </Link>
        <ChevronLeft size={13} />
        <Link href={`/products?mode=${mode}`} className="transition-colors hover:text-accent">
          محصولات
        </Link>
        <ChevronLeft size={13} />
        <Link
          href={`/products?mode=${mode}&cat=${encodeURIComponent(product.category)}`}
          className="transition-colors hover:text-accent"
        >
          {product.categoryLabel}
        </Link>
        <ChevronLeft size={13} />
        <span className="font-bold text-ink">{product.name}</span>
      </nav>

      <ProductModeProvider key={mode} initialMode={mode}>
      <div className="mt-8 grid gap-10 lg:grid-cols-2 lg:gap-14">
        {/* gallery */}
        <Reveal className="relative">
          <ProductGallery images={product.images} retailImages={product.retailImages} wholesaleImages={product.wholesaleImages} retailMobileImages={product.retailMobileImages} wholesaleMobileImages={product.wholesaleMobileImages} desktopObjectPosition={product.desktopObjectPosition} mobileObjectPosition={product.mobileObjectPosition} productName={product.name} badge={product.badge} />
        </Reveal>

        {/* info */}
        <div>
          <Reveal>
            <span className="inline-block rounded-full border border-line px-3.5 py-1.5 text-[11px] font-bold text-muted">
              {product.categoryLabel}
            </span>
            <h1 className="mt-4 text-2xl font-black leading-snug sm:text-4xl">
              <RichText value={product.textFormatting?.name} fallback={product.name} />
            </h1>
            {product.subtitle && (
              <RichText as="p" className="mt-2 text-sm text-muted" value={product.textFormatting?.subtitle} fallback={product.subtitle} />
            )}
          </Reveal>

          <Reveal delay={80}>
            <div className="card mt-7 p-6 space-y-6">
              <div className="flex flex-wrap items-center justify-end gap-4">
                {offer.available ? (
                  <span className="flex items-center gap-1.5 rounded-full bg-emerald-400/10 px-4 py-2 text-xs font-bold text-emerald-600">
                    <PackageCheck size={15} /> موجود — آماده ارسال فوری
                  </span>
                ) : (
                  <span className="flex items-center gap-1.5 rounded-full bg-rose-400/10 px-4 py-2 text-xs font-bold text-rose-500">
                    <PackageX size={15} /> ناموجود
                  </span>
                )}
              </div>

              {/* Wholesale Tiers Table if product has tiers */}
              {Array.isArray(product.wholesaleTiers) && product.wholesaleTiers.length > 0 && (
                <WholesaleOnly>
                <div className="rounded-2xl border border-line bg-surface/50 p-4 space-y-2">
                  <p className="text-xs font-black text-ink">تخفیف‌های پلکانی سفارش عمده:</p>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
                    {product.wholesaleTiers.map((tier, idx) => (
                      <div key={idx} className="rounded-xl border border-line bg-card p-2 text-center">
                        <span className="block text-[11px] text-muted">
                          {tier.label || `${tier.minQty}+ بسته`}
                        </span>
                        <span className="block font-mono text-sm font-black text-accent mt-0.5">
                          {formatPrice(tier.price)} ت
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
                </WholesaleOnly>
              )}

              {/* Add to cart action with quantity selector */}
              <div className="border-t border-line pt-6">
                <AddToCartButton product={product} size="lg" showQty />
              </div>

              <div className="flex items-center gap-3">
                <a
                  href={telHref(phone)}
                  className="btn btn-ghost h-12 flex-1 text-xs font-bold"
                >
                  <Phone size={16} />
                  مشاوره محصولات و پشتیبانی — {toFa(phone)}
                </a>
              </div>
              <p className="text-center text-[11px] leading-5 text-muted">
                امکان ثبت مستقیم سفارش، صدور آنی کد رهگیری و ارسال سریع پستی و تیپاکس به سراسر کشور.
              </p>

              <div className="grid grid-cols-3 gap-2 border-t border-line pt-5 text-center">
                {[
                  { icon: Truck, t: "ارسال سراسری" },
                  { icon: BadgeCheck, t: "قیمت همکاری" },
                  { icon: Box, t: "بسته‌بندی شکیل" },
                ].map((x) => (
                  <div key={x.t} className="flex flex-col items-center gap-1.5 py-1">
                    <x.icon size={18} className="text-accent" />
                    <span className="text-[10px] text-muted">{x.t}</span>
                  </div>
                ))}
              </div>
            </div>
          </Reveal>

          {product.contents.length > 0 && (
            <Reveal delay={140}>
              <div className="card mt-5 p-6">
                <h2 className="text-sm font-extrabold">محتویات بسته</h2>
                <ul className="mt-4 grid gap-2.5 sm:grid-cols-2">
                  {product.contents.map((c, i) => (
                    <li key={i} className="flex items-center gap-2.5 text-[13px] text-muted">
                      <CircleCheck size={15} className="shrink-0 text-accent" />
                      <RichText value={product.textFormatting?.[`contents.${i}`]} fallback={c} />
                    </li>
                  ))}
                </ul>
              </div>
            </Reveal>
          )}

          {product.features.length > 0 && (
            <Reveal delay={200}>
              <div className="card mt-5 p-6">
                <h2 className="text-sm font-extrabold">ویژگی‌های کلیدی</h2>
                <ul className="mt-4 space-y-2.5">
                  {product.features.map((f, i) => (
                    <li key={i} className="flex items-start gap-2.5 text-[13px] leading-6 text-muted">
                      <CircleCheck size={15} className="mt-1 shrink-0 text-accent" />
                      <RichText value={product.textFormatting?.[`features.${i}`]} fallback={f} />
                    </li>
                  ))}
                </ul>
              </div>
            </Reveal>
          )}
        </div>
      </div>
      </ProductModeProvider>

      {/* description */}
      {paragraphs.length > 0 && (
        <Reveal className="mt-16">
          <div className="card p-7 sm:p-10">
            <h2 className="flex items-center gap-3 text-xl font-black">
              <span className="h-6 w-1.5 rounded-full bg-gradient-to-b from-accent2 to-accent" />
              توضیحات محصول
            </h2>
            <RichText as="div" className="mt-6 whitespace-pre-line text-[14px] leading-8 text-muted" value={product.textFormatting?.description} fallback={product.description} />
          </div>
        </Reveal>
      )}

      {/* related */}
      {relatedFinal.length > 0 && (
        <section className="mt-20">
          <div className="flex items-end justify-between">
            <h2 className="text-2xl font-black leading-snug">محصولات مرتبط</h2>
            <Link
              href={`/products?mode=${mode}`}
              className="flex items-center gap-1.5 text-xs font-bold text-muted transition-colors hover:text-accent"
            >
              همه محصولات <ArrowLeft size={14} />
            </Link>
          </div>
          <div className="mt-8 grid grid-cols-1 gap-3 min-[360px]:grid-cols-2 md:gap-5 lg:grid-cols-3">
            {relatedFinal.map((p) => (
              <ProductCard key={p.id} product={p} mode={mode} phone={phone} />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
