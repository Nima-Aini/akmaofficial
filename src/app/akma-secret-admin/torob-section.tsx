"use client";

import { useEffect, useState } from "react";
import { formatPrice } from "@/lib/format";

const endpoint = "/api/admin/torob";
const filters = {
  all: "همه محصولات", retail: "محصولات تکی", wholesale: "محصولات عمده",
  available: "موجود", unavailable: "ناموجود", included: "فعال در ترب", excluded: "غیرفعال در ترب",
  failed: "خطاها و موارد حذف‌شده", pending: "در انتظار به‌روزرسانی",
};
const states: Record<string, string> = {
  queued: "در صف فروشگاه", dispatching: "در حال ارسال", retry: "تلاش مجدد زمان‌بندی شده",
  accepted: "پذیرفته شده، در انتظار پردازش ترب", failed: "ارسال ناموفق", removed: "حذف از خروجی API",
};
type Job = { product_id: number; mode: string; state: string; last_error?: string; next_attempt_at: string };
type Item = {
  key: string; id: string; name: string; mode: string; price: number; oldPrice?: number;
  image?: string; url?: string; available: boolean; eligible: boolean; updatedAt?: string; job?: Job;
};
type Dashboard = {
  endpoint: string; version: string; apiEnabled: boolean; envEnabled: boolean; jwtReady: boolean; webhookReady: boolean;
  lastAuth?: string; lastResponse?: string; lastAccepted?: string;
  counts: Record<"eligible" | "available" | "unavailable" | "excluded" | "pending" | "failed" | "removed", number>;
  page: number; pageCount: number; items: Item[]; problems: Job[];
};
type Diagnostic = {
  name: string; databaseAvailability: boolean; available: boolean; actualPrice: number; url?: string; image?: string;
  issues: string[]; job?: Job; metadata: unknown; structuredData: unknown; api: unknown; http: unknown;
};
const formatTime = (value?: string) => value
  ? new Date(value).toLocaleString("fa-IR", { timeZone: "Asia/Tehran" }) : "ثبت نشده";
const errorText = (code?: string) => {
  if (!code) return "—";
  switch (code) {
    case "http_401": return "توکن Webhook را در سرور بررسی کنید.";
    case "http_403": return "تطابق دامنه با مجوز ترب را بررسی کنید.";
    case "http_429": return "محدودیت تعداد درخواست ترب";
    case "timeout": return "مهلت اتصال به ترب پایان یافت.";
    case "network_error": return "خطای اتصال به ترب";
    default: return code;
  }
};

export function TorobSection({ toast, refreshProducts }: {
  toast: (text: string, ok?: boolean) => void;
  refreshProducts: () => Promise<void>;
}) {
  const [data, setData] = useState<Dashboard>();
  const [filter, setFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [preview, setPreview] = useState<Diagnostic>();
  const [activeItem, setActiveItem] = useState("");
  const [apiPreview, setApiPreview] = useState<unknown>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ filter, q: search, page: String(page) });
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(`${endpoint}?${params}`, { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error();
        setData(await response.json());
        setMessage("");
      } catch {
        if (!controller.signal.aborted) setMessage("دریافت اطلاعات اتصال ترب ناموفق بود.");
      }
    }, 180);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [filter, search, page, revision]);

  const refresh = () => setRevision((value) => value + 1);

  async function action(key: string, confirmation: string) {
    if (!window.confirm(confirmation)) return;
    setBusy(true);
    try {
      const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: key, keys: selected, confirmed: true }) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error);
      toast(`عملیات در فروشگاه ثبت شد. تعداد موارد: ${body.affected}`);
      refresh();
      if (key === "publish" || key === "exclude") await refreshProducts();
    } catch (error) {
      toast(error instanceof Error ? error.message : "عملیات ناموفق بود.", false);
    } finally { setBusy(false); }
  }

  async function diagnose(item: string, check?: "html" | "images") {
    setBusy(true);
    setActiveItem(item);
    try {
      const response = await fetch(`${endpoint}?${new URLSearchParams({ item, ...(check ? { check } : {}) })}`, { cache: "no-store" });
      if (!response.ok) throw new Error();
      setPreview(await response.json());
    } catch { toast("بررسی محصول انجام نشد.", false); }
    finally { setBusy(false); }
  }

  async function testApi() {
    setBusy(true);
    try {
      const response = await fetch(`${endpoint}?check=api`, { cache: "no-store" });
      if (!response.ok) throw new Error();
      setApiPreview(await response.json());
    } catch { toast("آزمایش ساختار API انجام نشد.", false); }
    finally { setBusy(false); }
  }

  async function copy(value: string) {
    try { await navigator.clipboard.writeText(value); toast("کپی شد."); }
    catch { toast("کپی در مرورگر در دسترس نیست.", false); }
  }

  return (
    <section dir="rtl" className="space-y-5">
      <h2 className="text-lg font-black">اتصال به ترب</h2>
      {message && <p role="alert" className="text-sm text-rose-500">{message}</p>}
      {!data && !message && <p className="text-sm text-muted">در حال دریافت اطلاعات</p>}
      {data && <>
        <div className="card space-y-3 p-4 text-sm">
          <p><b>وضعیت API</b> {data.apiEnabled && data.envEnabled ? "فعال" : "غیرفعال"} <code dir="ltr">{data.version}</code></p>
          <p><b>آدرس API</b> <code dir="ltr" className="break-all">{data.endpoint}</code></p>
          <p><b>احراز هویت JWT</b> {data.jwtReady ? "کلید و مخاطب تنظیم شده‌اند" : "مخاطب API را بررسی کنید"}</p>
          <p><b>تنظیمات Webhook</b> {data.webhookReady ? "توکن و مجوز ارسال تنظیم شده‌اند" : "ارسال غیرفعال است یا توکن ثبت نشده"}</p>
          <p>آخرین درخواست احراز هویت شده {formatTime(data.lastAuth)}</p>
          <p>آخرین پاسخ موفق API {formatTime(data.lastResponse)}</p>
          <p>آخرین پذیرش Webhook {formatTime(data.lastAccepted)}</p>
          <div className="flex flex-wrap gap-2">
            <button className="btn btn-ghost px-3 py-2" onClick={() => copy(data.endpoint)}>کپی آدرس API</button>
            <button className="btn btn-ghost px-3 py-2" onClick={testApi} disabled={busy}>آزمایش ساختار API</button>
            <button className="btn btn-ghost px-3 py-2" disabled={busy}
              onClick={() => action(data.apiEnabled ? "api-disable" : "api-enable", "تغییر وضعیت API را تأیید می‌کنید؟")}>
              {data.apiEnabled ? "غیرفعال کردن API" : "فعال کردن API"}
            </button>
          </div>
          {!data.envEnabled && <p className="text-xs text-muted">فعال‌سازی محیط سرور نیز لازم است.</p>}
        </div>
        <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-3">
          {([
            ["eligible", "مجاز برای خروجی"], ["available", "موجود در خروجی"], ["unavailable", "ناموجود در خروجی"],
            ["excluded", "خارج از خروجی"], ["pending", "اعلان در انتظار"], ["failed", "اعلان ناموفق"], ["removed", "حذف از خروجی"],
          ] as const).map(([key, label]) => <div className="card p-3" key={key}><dt>{label}</dt><dd className="font-black">{data.counts[key]}</dd></div>)}
        </dl>
        <div className="card space-y-3 p-4 text-xs">
          <div className="grid gap-2 sm:grid-cols-2">
            <input className="rounded-lg border border-line bg-surface p-2.5" aria-label="جستجوی محصولات ترب" placeholder="نام، شناسه یا نشانی محصول" value={search}
              onChange={(event) => { setSearch(event.target.value); setPage(1); }} />
            <select className="rounded-lg border border-line bg-surface p-2.5" aria-label="فیلتر محصولات ترب" value={filter}
              onChange={(event) => { setFilter(event.target.value); setPage(1); }}>
              {Object.entries(filters).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </div>
          <div className="flex flex-wrap gap-2">
            <button className="btn btn-ghost p-2" disabled={busy || !selected.length} onClick={() => action("publish", "فعال‌سازی خروجی ترب برای موارد انتخاب‌شده را تأیید می‌کنید؟ برای عمده، مقدار و تصویر بسته را بررسی کنید.")}>فعال‌سازی منتخب</button>
            <button className="btn btn-ghost p-2" disabled={busy || !selected.length} onClick={() => action("exclude", "حذف موارد انتخاب‌شده از خروجی API را تأیید می‌کنید؟")}>غیرفعال کردن منتخب</button>
            <button className="btn btn-ghost p-2" disabled={busy || !selected.length} onClick={() => action("queue", "محصولات منتخب به صف ارسال اضافه شوند؟")}>ارسال تغییرات محصولات منتخب</button>
            <button className="btn btn-ghost p-2" disabled={busy} onClick={() => action("queue-all", "تمام محصولات مجاز به صف ارسال اضافه شوند؟")}>ارسال تغییرات همه محصولات فعال</button>
            <button className="btn btn-ghost p-2" disabled={busy} onClick={() => action("retry", "همه اعلان‌های ناموفق دوباره در صف قرار بگیرند؟")}>تلاش مجدد برای موارد ناموفق</button>
            <button className="btn btn-ghost p-2" onClick={() => { setFilter("failed"); setPage(1); }}>مشاهده خطاها</button>
          </div>
          <div className="flex flex-wrap gap-2">
            <button className="btn btn-ghost p-2" onClick={() => setSelected(data.items.map((item) => item.key))}>انتخاب صفحه</button>
            <button className="btn btn-ghost p-2" onClick={() => setSelected([])}>پاک کردن انتخاب</button>
            <span className="self-center">{selected.length} مورد انتخاب شده</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] text-right">
              <thead><tr>{["انتخاب", "تصویر", "نام", "شناسه ترب", "نوع فروش", "قیمت فعلی", "قبل از تخفیف", "موجودی", "لینک", "خروجی ترب", "آخرین تغییر", "وضعیت ارسال", "خطا", "بررسی"].map((label) => <th className="border-b border-line p-2" key={label}>{label}</th>)}</tr></thead>
              <tbody>{data.items.map((item) => <tr key={item.key} className="border-b border-line [&>td]:p-2">
                <td><input type="checkbox" aria-label={`انتخاب ${item.name}`} checked={selected.includes(item.key)} onChange={(e) => setSelected((items) => e.target.checked ? [...items, item.key] : items.filter((key) => key !== item.key))} /></td>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <td>{item.image && <img src={item.image} alt="" width={40} height={40} className="size-10 rounded object-contain" loading="lazy" />}</td>
                <td>{item.name}</td><td dir="ltr">{item.id}</td><td>{item.mode === "retail" ? "تکی" : "عمده"}</td>
                <td>{formatPrice(item.price)}</td><td>{item.oldPrice ? formatPrice(item.oldPrice) : "—"}</td>
                <td>{item.available ? "موجود" : "ناموجود"}</td>
                <td>{item.url && <a className="text-accent" href={item.url} target="_blank" rel="noreferrer">باز کردن</a>}</td>
                <td>{item.eligible ? "فعال" : "غیرفعال"}</td><td>{formatTime(item.updatedAt)}</td>
                <td>{item.job ? states[item.job.state] : "ثبت نشده"}</td><td>{errorText(item.job?.last_error)}</td>
                <td><button className="text-accent" disabled={busy} onClick={() => diagnose(item.key)}>بررسی اطلاعات محصول</button></td>
              </tr>)}</tbody>
            </table>
          </div>
          {!data.items.length && <p>محصولی با این فیلتر یافت نشد.</p>}
          <div className="flex items-center gap-3">
            <button className="btn btn-ghost p-2" disabled={data.page <= 1} onClick={() => setPage(data.page - 1)}>صفحه قبل</button>
            <span>{data.page} از {data.pageCount}</span>
            <button className="btn btn-ghost p-2" disabled={data.page >= data.pageCount} onClick={() => setPage(data.page + 1)}>صفحه بعد</button>
          </div>
          {data.problems.length > 0 && <ul className="space-y-1">{data.problems.map((job) => <li key={`${job.product_id}:${job.mode}`}>
            {job.product_id} · {job.mode === "retail" ? "تکی" : "عمده"} · {states[job.state]} · {job.state === "removed" ? "وضعیت نمایش را از پشتیبانی ترب پیگیری کنید." : errorText(job.last_error)}
          </li>)}</ul>}
        </div>
      </>}
      {preview && <div className="card space-y-3 p-4 text-sm">
        <h3 className="font-black">بررسی اطلاعات {preview.name}</h3>
        <p>موجودی پایگاه داده {preview.databaseAvailability ? "موجود" : "ناموجود"}</p>
        <p>قیمت خرید {formatPrice(preview.actualPrice)} تومان</p>
        <p>امکان خرید {preview.available ? "دارد" : "ندارد"}</p>
        <p>آخرین وضعیت {preview.job ? states[preview.job.state] : "ثبت نشده"}</p>
        {preview.job?.state === "retry" && <p>تلاش بعدی {formatTime(preview.job.next_attempt_at)}</p>}
        {preview.url && <p><a className="text-accent" href={preview.url}>صفحه محصول</a></p>}
        {preview.image && <p><a className="text-accent" href={preview.image}>تصویر محصول</a></p>}
        <ul className="space-y-1 text-rose-500">{preview.issues.map((issue) => <li key={issue}>{issue}</li>)}</ul>
        <div className="flex flex-wrap gap-2 text-xs">
          <button className="btn btn-ghost p-2" disabled={busy} onClick={() => diagnose(activeItem, "html")}>بررسی متاتگ‌ها</button>
          <button className="btn btn-ghost p-2" disabled={busy} onClick={() => diagnose(activeItem, "images")}>آزمایش دسترسی تصاویر</button>
          <button className="btn btn-ghost p-2" onClick={() => copy(JSON.stringify(preview, null, 2))}>کپی JSON بررسی</button>
        </div>
        <pre dir="ltr" className="max-h-96 overflow-auto rounded-lg bg-surface p-3 text-xs">{JSON.stringify(preview, null, 2)}</pre>
      </div>}
      {apiPreview != null && <div className="card space-y-3 p-4">
        <h3 className="text-sm font-bold">نتیجه آزمایش محلی ساختار API</h3>
        <pre dir="ltr" className="max-h-96 overflow-auto rounded-lg bg-surface p-3 text-xs">{JSON.stringify(apiPreview, null, 2)}</pre>
      </div>}
    </section>
  );
}
