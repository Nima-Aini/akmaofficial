"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  CheckCircle2,
  ShieldCheck,
  ShoppingBag,
  Truck,
  Check,
  CreditCard,
  Lock,
  Sparkle,
  LogIn,
} from "lucide-react";
import { useCart } from "@/context/cart-context";
import { formatPrice, normalizePhone, toEnDigits, toFa } from "@/lib/format";

type CustomerInfo = {
  id?: number;
  phone?: string;
  name?: string;
  province?: string;
  city?: string;
  address?: string;
  postalCode?: string;
  companyName?: string;
  isWholesale?: boolean;
};

export default function CheckoutPage() {
  const { items, totalAmount, totalCount, cartMode, totalWholesaleSavings } = useCart();

  const [customer, setCustomer] = useState<CustomerInfo | null>(null);
  const [authChecking, setAuthChecking] = useState(true);

  // Quick Inline OTP login states for non-authenticated customers
  const [otpPhone, setOtpPhone] = useState("");
  const [otpCode, setOtpCode] = useState("");
  const [otpSent, setOtpSent] = useState(false);
  const [demoCodeHint, setDemoCodeHint] = useState<string | null>(null);
  const [otpLoading, setOtpLoading] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  // Order Details
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [province, setProvince] = useState("");
  const [city, setCity] = useState("");
  const [address, setAddress] = useState("");
  const [postalCode, setPostalCode] = useState("");
  const [companyName, setCompanyName] = useState("");
  const [notes, setNotes] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Check auth session
  useEffect(() => {
    fetch("/api/customer/auth")
      .then((r) => r.json())
      .then((data) => {
        if (data.authenticated && data.customer) {
          setCustomer(data.customer);
          setName(data.customer.name || "");
          setPhone(data.customer.phone || "");
          setProvince(data.customer.province || "");
          setCity(data.customer.city || "");
          setAddress(data.customer.address || "");
          setPostalCode(data.customer.postalCode || "");
          setCompanyName(data.customer.companyName || "");
        }
      })
      .catch(() => {})
      .finally(() => setAuthChecking(false));
  }, []);

  const handleSendOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    const clean = normalizePhone(otpPhone);
    if (!clean || clean.length < 10) {
      setAuthError("لطفاً شماره موبایل معتبر (۱۱ رقم) وارد کنید.");
      return;
    }

    setOtpLoading(true);
    try {
      const res = await fetch("/api/customer/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "send_otp", phone: clean }),
      });
      const data = await res.json();
      if (res.ok && data.ok) {
        setOtpSent(true);
        if (data.demoCode) setDemoCodeHint(data.demoCode);
      } else {
        setAuthError(data.error || "خطا در ارسال کد تأیید");
      }
    } catch {
      setAuthError("خطا در برقراری ارتباط با سرور");
    } finally {
      setOtpLoading(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    const clean = normalizePhone(otpPhone);
    if (!otpCode.trim()) {
      setAuthError("لطفاً کد تأیید دریافتی را وارد کنید.");
      return;
    }

    setOtpLoading(true);
    try {
      const res = await fetch("/api/customer/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "verify_otp", phone: clean, code: otpCode }),
      });
      const data = await res.json();
      if (res.ok && data.ok && data.customer) {
        setCustomer(data.customer);
        setName(data.customer.name || "");
        setPhone(data.customer.phone || clean);
        setProvince(data.customer.province || "");
        setCity(data.customer.city || "");
        setAddress(data.customer.address || "");
        setPostalCode(data.customer.postalCode || "");
        setCompanyName(data.customer.companyName || "");
      } else {
        setAuthError(data.error || "کد تأیید نادرست است");
      }
    } catch {
      setAuthError("خطا در اتصال به سرور");
    } finally {
      setOtpLoading(false);
    }
  };

  const isWholesaleOrder = cartMode === "wholesale";

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!customer) {
      setError("برای تکمیل خرید، لطفاً ابتدا شماره همراه خود را وارد و تأیید نمایید.");
      return;
    }

    const cleanPhone = normalizePhone(phone || customer.phone || "");
    if (!name.trim()) {
      setError("لطفاً نام و نام خانوادگی خود را وارد کنید.");
      return;
    }
    if (!cleanPhone || cleanPhone.length < 10) {
      setError("لطفاً شماره تماس معتبر (۱۰ یا ۱۱ رقم) وارد کنید.");
      return;
    }
    if (!address.trim() || address.trim().length < 8) {
      setError("لطفاً آدرس دقیق پستی جهت ارسال را بنویسید.");
      return;
    }
    if (!/^\d{10}$/.test(toEnDigits(postalCode).trim())) {
      setError("کد پستی باید ۱۰ رقم باشد.");
      return;
    }
    if (items.length === 0) {
      setError("سبد خرید شما خالی است.");
      return;
    }

    setLoading(true);
    try {
      const res = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderType: isWholesaleOrder ? "wholesale" : "retail",
          customerName: name.trim(),
          customerPhone: cleanPhone,
          customerProvince: province.trim(),
          customerCity: city.trim(),
          customerAddress: address.trim(),
          postalCode: toEnDigits(postalCode).trim(),
          notes: notes.trim(),
          paymentMethod: "online",
          items,
        }),
      });

      const data = await res.json();
      if(res.status===409 && data.review && data.intentId){
        window.location.assign("/checkout/result?"+new URLSearchParams({status:"review",intent:data.intentId}));
        return;
      }
      if (res.ok && data.ok) {
        // Also save profile details to customer account for convenience
        fetch("/api/customer/profile", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: name.trim(),
            province: province.trim(),
            city: city.trim(),
            address: address.trim(),
            postalCode: toEnDigits(postalCode).trim(),
            companyName: companyName.trim(),
          }),
        }).catch(() => {});

        if (data.paymentLink) {
          try { sessionStorage.setItem("akma_checkout_" + cartMode, data.intentId); }
          catch { /* Payment can proceed without automatic cart cleanup. */ }
          window.location.assign(data.paymentLink);
        } else {
          setError("درگاه پرداخت در دسترس نیست؛ لطفاً دوباره تلاش کنید.");
        }
      } else {
        setError(data.error || "خطا در ثبت سفارش. لطفاً دوباره تلاش کنید.");
      }
    } catch {
      setError("خطا در اتصال به سرور. اینترنت خود را بررسی کنید.");
    } finally {
      setLoading(false);
    }
  };

  // EMPTY CART VIEW
  if (items.length === 0) {
    return (
      <div className="mx-auto max-w-xl px-4 py-20 text-center sm:px-6 lg:px-8">
        <div className="rounded-[2.5rem] border border-[#E7E3DC] bg-white p-10 shadow-xs">
          <div className="mx-auto grid size-16 place-items-center rounded-2xl bg-[#FAF8F5] text-[#8C827A]">
            <ShoppingBag size={28} />
          </div>
          <h1 className="mt-5 text-xl font-black text-[#1C1816]">سبد خرید شما در حال حاضر خالی است</h1>
          <p className="mt-2 text-xs leading-6 text-[#78716C]">
            برای ثبت سفارش ابتدا کالاهای موردنظر خود را از کاتالوگ فروشگاه انتخاب فرمایید.
          </p>
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            <Link
              href="/products?mode=retail"
              className="inline-flex items-center rounded-full bg-[#8E111E] text-white px-6 py-3 text-xs font-black shadow-xs"
            >
              مشاهده محصولات تکی
            </Link>
            <Link
              href="/products?mode=wholesale"
              className="inline-flex items-center rounded-full border border-[#E7E3DC] bg-white text-[#2A2421] px-6 py-3 text-xs font-black shadow-xs"
            >
              خرید عمده و همکاری
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6 lg:px-8 bg-[#FAF8F5]">
      <header className="text-center space-y-1">
        <span className="inline-block rounded-full bg-[#8E111E]/10 px-3.5 py-1 text-xs font-black text-[#8E111E]">
          {isWholesaleOrder ? "ثبت سفارش عمده و همکاری" : "ثبت نهایی سفارش تکی"}
        </span>
        <h1 className="text-2xl sm:text-4xl font-black text-[#1C1816]">
          مشخصات گیرنده و صدور پیش‌فاکتور
        </h1>
        <p className="text-xs text-[#78716C]">
          اطلاعات دقیق ارسال را وارد فرمایید تا فاکتور رسمی و لینک پرداخت صادر گردد.
        </p>
      </header>

      {/* Main Grid: Form vs Cart Order Summary */}
      <div className="mt-10 grid gap-8 lg:grid-cols-[1.4fr_1fr]">
        <div className="space-y-6">

          {/* STEP 1: Authentication Guard */}
          <div className="rounded-[2rem] border border-[#E7E3DC] bg-white p-6 sm:p-8 shadow-xs space-y-5">
            <div className="flex items-center justify-between border-b border-[#F0ECE4] pb-4">
              <h2 className="flex items-center gap-2.5 text-base font-black text-[#1C1816]">
                <span className="grid size-7 place-items-center rounded-full bg-[#8E111E] text-xs font-black text-white">
                  ۱
                </span>
                <span>حساب کاربری خریدار</span>
              </h2>
              {customer && (
                <span className="text-xs font-bold text-emerald-600 flex items-center gap-1">
                  <CheckCircle2 size={15} /> وارد شده‌اید
                </span>
              )}
            </div>

            {authChecking ? (
              <div className="py-6 text-center text-xs text-[#78716C]">
                در حال بررسی وضعیت کاربری…
              </div>
            ) : customer ? (
              <div className="flex items-center justify-between rounded-2xl bg-[#FAF8F5] border border-[#E7E3DC] p-4 text-xs">
                <div>
                  <p className="font-black text-[#1C1816]">{customer.name || "کاربر آکما"}</p>
                  <p className="text-[#78716C] mt-0.5" dir="ltr">{customer.phone}</p>
                </div>
                <Link
                  href="/account"
                  className="text-xs font-bold text-[#8E111E] hover:underline"
                >
                  ویرایش پروفایل
                </Link>
              </div>
            ) : (
              /* Inline Login Form for non-logged in users */
              <div className="rounded-2xl bg-[#FAF8F5] border border-[#8E111E]/20 p-5 space-y-4">
                <div className="flex items-center gap-2 text-xs font-bold text-[#8E111E]">
                  <Lock size={15} />
                  <span>ثبت سفارش نیازمند ورود به حساب کاربری است (احراز هویت پیامکی).</span>
                </div>

                {!otpSent ? (
                  <form onSubmit={handleSendOtp} className="space-y-3">
                    <label className="block text-xs font-bold text-[#4A423D]">
                      شماره تلفن همراه خود را وارد کنید:
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="tel"
                        dir="ltr"
                        placeholder="09123456789"
                        value={otpPhone}
                        onChange={(e) => setOtpPhone(e.target.value)}
                        className="flex-1 rounded-xl border border-[#E7E3DC] bg-white px-4 py-2.5 text-sm text-[#1C1816] outline-hidden focus:border-[#8E111E]"
                      />
                      <button
                        type="submit"
                        disabled={otpLoading}
                        className="inline-flex items-center gap-2 rounded-xl bg-[#8E111E] text-white px-5 py-2.5 text-xs font-black shadow-xs hover:bg-[#720C17] disabled:opacity-50"
                      >
                        <LogIn size={15} />
                        <span>{otpLoading ? "ارسال…" : "دریافت کد"}</span>
                      </button>
                    </div>
                  </form>
                ) : (
                  <form onSubmit={handleVerifyOtp} className="space-y-3 animate-in fade-in duration-200">
                    <div className="flex items-center justify-between text-xs text-[#78716C]">
                      <span>کد ۵ رقمی به {otpPhone} ارسال شد:</span>
                      <button
                        type="button"
                        onClick={() => {
                          setOtpSent(false);
                          setDemoCodeHint(null);
                        }}
                        className="text-[#8E111E] underline"
                      >
                        تغییر شماره
                      </button>
                    </div>

                    {demoCodeHint && (
                      <p className="text-[11px] font-bold text-amber-700 bg-amber-50 p-2 rounded-lg border border-amber-200">
                        کد آزمایشی برای تست سریع: <span className="font-mono">{demoCodeHint}</span>
                      </p>
                    )}

                    <div className="flex gap-2">
                      <input
                        type="text"
                        dir="ltr"
                        maxLength={5}
                        placeholder="12345"
                        value={otpCode}
                        onChange={(e) => setOtpCode(e.target.value)}
                        className="flex-1 rounded-xl border border-[#E7E3DC] bg-white px-4 py-2.5 text-sm font-mono tracking-widest text-center text-[#1C1816] outline-hidden focus:border-[#8E111E]"
                      />
                      <button
                        type="submit"
                        disabled={otpLoading}
                        className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 text-white px-6 py-2.5 text-xs font-black shadow-xs hover:bg-emerald-700 disabled:opacity-50"
                      >
                        <Check size={16} />
                        <span>{otpLoading ? "تأیید…" : "ورود به حساب"}</span>
                      </button>
                    </div>
                  </form>
                )}

                {authError && (
                  <p className="text-xs font-bold text-rose-600 bg-rose-50 p-2 rounded-lg">
                    {authError}
                  </p>
                )}
              </div>
            )}
          </div>

          {/* STEP 2: Shipping & Delivery Details */}
          <form onSubmit={handleSubmit} className="space-y-6">
            <div className="rounded-[2rem] border border-[#E7E3DC] bg-white p-6 sm:p-8 shadow-xs space-y-5">
              <h2 className="flex items-center gap-2.5 text-base font-black text-[#1C1816] border-b border-[#F0ECE4] pb-4">
                <span className="grid size-7 place-items-center rounded-full bg-[#8E111E] text-xs font-black text-white">
                  ۲
                </span>
                <span>اطلاعات آدرس و تحویل‌گیرنده</span>
              </h2>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-bold text-[#4A423D] mb-1.5">
                    نام و نام خانوادگی تحویل‌گیرنده *
                  </label>
                  <input
                    type="text"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="مثال: علی رضایی"
                    className="w-full rounded-xl border border-[#E7E3DC] bg-[#FAF8F5] px-4 py-2.5 text-sm text-[#1C1816] outline-hidden focus:border-[#8E111E] focus:bg-white"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-[#4A423D] mb-1.5">
                    شماره موبایل جهت هماهنگی و ارسال پیامک *
                  </label>
                  <input
                    type="tel"
                    required
                    dir="ltr"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder="09123456789"
                    className="w-full rounded-xl border border-[#E7E3DC] bg-[#FAF8F5] px-4 py-2.5 text-sm text-[#1C1816] outline-hidden focus:border-[#8E111E] focus:bg-white"
                  />
                </div>
              </div>

              {isWholesaleOrder && (
                <div>
                  <label className="block text-xs font-bold text-[#4A423D] mb-1.5">
                    نام فروشگاه / شرکت / مرکز پخش (اختیاری جهت درج در فاکتور رسمی)
                  </label>
                  <input
                    type="text"
                    value={companyName}
                    onChange={(e) => setCompanyName(e.target.value)}
                    placeholder="مثال: فروشگاه کفش اسپرت پارس"
                    className="w-full rounded-xl border border-[#E7E3DC] bg-[#FAF8F5] px-4 py-2.5 text-sm text-[#1C1816] outline-hidden focus:border-[#8E111E] focus:bg-white"
                  />
                </div>
              )}

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-bold text-[#4A423D] mb-1.5">استان</label>
                  <input
                    type="text"
                    value={province}
                    onChange={(e) => setProvince(e.target.value)}
                    placeholder="مثال: تهران"
                    className="w-full rounded-xl border border-[#E7E3DC] bg-[#FAF8F5] px-4 py-2.5 text-sm text-[#1C1816] outline-hidden focus:border-[#8E111E] focus:bg-white"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-[#4A423D] mb-1.5">شهر</label>
                  <input
                    type="text"
                    value={city}
                    onChange={(e) => setCity(e.target.value)}
                    placeholder="مثال: تهران"
                    className="w-full rounded-xl border border-[#E7E3DC] bg-[#FAF8F5] px-4 py-2.5 text-sm text-[#1C1816] outline-hidden focus:border-[#8E111E] focus:bg-white"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-[#4A423D] mb-1.5">
                  آدرس دقیق پستی *
                </label>
                <textarea
                  required
                  rows={3}
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  placeholder="خیابان، کوچه، پلاک، واحد…"
                  className="w-full rounded-xl border border-[#E7E3DC] bg-[#FAF8F5] p-3 text-sm text-[#1C1816] outline-hidden focus:border-[#8E111E] focus:bg-white"
                />
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-bold text-[#4A423D] mb-1.5">
                    کد پستی ۱۰ رقمی *
                  </label>
                  <input
                    type="text"
                    dir="ltr"
                    maxLength={10}
                    required
                    value={postalCode}
                    onChange={(e) => setPostalCode(e.target.value)}
                    placeholder="1234567890"
                    className="w-full rounded-xl border border-[#E7E3DC] bg-[#FAF8F5] px-4 py-2.5 text-sm text-[#1C1816] outline-hidden focus:border-[#8E111E] focus:bg-white font-mono"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-[#4A423D] mb-1.5">
                    یادداشت یا نحوه ارسال (تیپاکس / باربری / پست)
                  </label>
                  <input
                    type="text"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="توضیحات تکمیلی یا درخواست ارسال با باربری…"
                    className="w-full rounded-xl border border-[#E7E3DC] bg-[#FAF8F5] px-4 py-2.5 text-sm text-[#1C1816] outline-hidden focus:border-[#8E111E] focus:bg-white"
                  />
                </div>
              </div>
            </div>

            {/* STEP 3: Payment Method */}
            <div className="rounded-[2rem] border border-[#E7E3DC] bg-white p-6 sm:p-8 shadow-xs space-y-4">
              <h2 className="flex items-center gap-2.5 text-base font-black text-[#1C1816] border-b border-[#F0ECE4] pb-4">
                <span className="grid size-7 place-items-center rounded-full bg-[#8E111E] text-xs font-black text-white">
                  ۳
                </span>
                <span>انتخاب روش تسویه‌حساب</span>
              </h2>

              <p className="text-xs font-bold text-[#1C1816]">پرداخت امن آنلاین؛ سفارش پس از تأیید بانک ثبت می‌شود.</p>
            </div>

            {error && (
              <div className="rounded-2xl border border-rose-200 bg-rose-50 p-4 text-xs font-bold text-rose-700">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={loading || !customer}
              className="w-full inline-flex items-center justify-center gap-2 rounded-full bg-[#8E111E] hover:bg-[#720C17] text-white h-14 text-sm font-black shadow-lg shadow-[#8E111E]/25 transition-transform active:scale-95 disabled:opacity-50"
            >
              <CreditCard size={18} />
              <span>
                {loading
                  ? "در حال ثبت سفارش…"
                  : !customer
                    ? "لطفاً ابتدا با شماره همراه وارد شوید"
                    : `ورود به درگاه پرداخت — ${formatPrice(totalAmount)} تومان`}
              </span>
            </button>
          </form>
        </div>

        {/* Order Summary Sidebar */}
        <aside className="space-y-6">
          <div className="rounded-[2rem] border border-[#E7E3DC] bg-white p-6 shadow-xs space-y-5 sticky top-28">
            <h3 className="text-sm font-black text-[#1C1816] border-b border-[#F0ECE4] pb-3">
              خلاصه اقلام فاکتور ({toFa(totalCount)} قلم)
            </h3>

            <div className="max-h-72 overflow-y-auto space-y-3 divide-y divide-[#F0ECE4]">
              {items.map((it) => (
                <div key={it.productId} className="pt-3 first:pt-0 flex items-center gap-3">
                  <div className="size-14 rounded-xl border border-[#E7E3DC] bg-[#FAF8F5] p-1 shrink-0 overflow-hidden">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={it.productImage}
                      alt={it.productName}
                      className="size-full object-contain"
                    />
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="line-clamp-1 text-xs font-black text-[#1C1816]">
                      {it.productName}
                    </p>
                    <div className="flex items-center justify-between text-[11px] text-[#78716C] mt-1">
                      <span>{it.mode === "wholesale" ? `${toFa(it.quantity)} بسته × ${toFa(it.wholesalePackSize || 1)} عدد` : `تعداد: ${toFa(it.quantity)} ${it.retailUnitLabel || "عدد"}`}</span>
                      <span className="font-mono text-xs font-bold text-[#8E111E]">
                        {formatPrice(it.price * it.quantity)} ت
                      </span>
                    </div>
                    {it.tierLabel && (
                      <span className="inline-block text-[9px] text-[#8E111E] font-bold mt-0.5">
                        {it.tierLabel}
                      </span>
                    )}
                    {it.mode === "wholesale" && <span className="block text-[9px] text-[#78716C]">مجموع: {toFa(it.totalUnits ?? it.quantity)} عدد محصول</span>}
                  </div>
                </div>
              ))}
            </div>

            {totalWholesaleSavings > 0 && (
              <div className="rounded-xl bg-emerald-50 border border-emerald-200 p-3 text-xs text-emerald-800 flex items-center justify-between font-bold">
                <span>سود شما از تخفیف عمده:</span>
                <span>{formatPrice(totalWholesaleSavings)} تومان</span>
              </div>
            )}

            <div className="border-t border-[#F0ECE4] pt-4 space-y-2 text-xs">
              <div className="flex justify-between text-[#78716C]">
                <span>جمع اقلام:</span>
                <span className="font-mono">{formatPrice(totalAmount)} تومان</span>
              </div>
              <div className="flex justify-between text-[#78716C]">
                <span>هزینه بسته‌بندی و ارسال:</span>
                <span className="text-emerald-600 font-bold">محاسبه در مقصد (تیپاکس)</span>
              </div>
              <div className="flex justify-between text-sm font-black text-[#8E111E] border-t border-[#F0ECE4] pt-3">
                <span>مبلغ نهایی فاکتور:</span>
                <span className="font-mono">{formatPrice(totalAmount)} تومان</span>
              </div>
            </div>

            <div className="pt-2 space-y-2 text-[11px] text-[#78716C] border-t border-[#F0ECE4]">
              <div className="flex items-center gap-2">
                <Truck size={14} className="text-[#8E111E] shrink-0" />
                <span>ارسال مستقیم از انبار مرکزی آکما با بسته‌بندی صنعتی</span>
              </div>
              <div className="flex items-center gap-2">
                <ShieldCheck size={14} className="text-[#8E111E] shrink-0" />
                <span>ضمانت سلامت فیزیکی مرسوله و تطابق کامل کالا</span>
              </div>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
