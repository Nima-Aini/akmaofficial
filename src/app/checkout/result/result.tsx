"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { CheckCircle2, XCircle, Copy, Check } from "lucide-react";
import { useCart } from "@/context/cart-context";
import { matchingCart, type Receipt } from "@/lib/checkout-receipt";

export default function Result({ receipt, intent, review: needsReview = false }: { intent?: string; receipt?: Receipt; review?: boolean }) {
  const { trackingCode, ref, trackId } = receipt ?? {};
  const isSuccess = Boolean(receipt);
  const [copied, setCopied] = useState(false);
  const { clearCart, storageHydrated, items, cartMode } = useCart();
  useEffect(() => {
    if (!receipt?.intentId || !storageHydrated) return;
    try {
      const key = "akma_checkout_" + receipt.mode;
      if (sessionStorage.getItem(key) !== receipt.intentId) return;
      sessionStorage.removeItem(key);
      if (matchingCart(receipt, cartMode, items)) clearCart();
    } catch { /* Keep the cart if storage is unavailable. */ }
  }, [receipt, storageHydrated, items, cartMode, clearCart]);

  const [verified,setVerified]=useState(false);
  useEffect(()=>{
    if(!needsReview || !intent || !/^[0-9a-f-]{36}$/i.test(intent)) return;
    let active=true;
    let timer:ReturnType<typeof setTimeout>;
    let delay=4000;
    async function check(){
      if(!active) return;
      try {
        const res=await fetch("/api/customer/payment-status?"+new URLSearchParams({intent:intent!}),
          {cache:"no-store",signal:AbortSignal.timeout(10000)});
        if(res.status===401 || res.status===404) return;
        if(res.ok){
          const data=await res.json();
          if(!active) return;
          if(data.state==="paid"){
            window.location.replace("/checkout/result?"+new URLSearchParams({status:"success",trackingCode:data.trackingCode,trackId:data.trackId}));
            return;
          }
          setVerified(data.state==="verified");
        }
      } catch { /* Retry only the read-only status check. */ }
      if(active){
        timer=setTimeout(check,delay);
        delay=Math.min(30000,delay*1.5);
      }
    }
    void check();
    return ()=>{active=false;clearTimeout(timer);};
  },[intent,needsReview]);
  const copyTracking = () => {
    if (trackingCode) {
      navigator.clipboard.writeText(trackingCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  return (
    <div className="mx-auto max-w-2xl px-4 py-12 sm:px-6">
      <div className="rounded-[2.5rem] border border-[#E7E3DC] bg-white p-6 sm:p-10 shadow-xl text-center space-y-6">
        {isSuccess ? (
          <>
            <div className="mx-auto grid size-20 place-items-center rounded-full bg-emerald-50 text-emerald-600 ring-8 ring-emerald-50/50">
              <CheckCircle2 size={44} />
            </div>

            <div className="space-y-2">
              <span className="inline-block rounded-full bg-emerald-100/80 px-4 py-1 text-xs font-black text-emerald-800">
                پرداخت آنلاین موفق
              </span>
              <h1 className="text-2xl sm:text-3xl font-black text-[#1C1816]">
                سفارش شما با موفقیت ثبت و پرداخت شد
              </h1>
              <p className="text-sm text-[#736B63]">
                از خرید شما سپاسگزاریم. سفارش شما جهت بسته‌بندی و ارسال به انبار آکما ارجاع داده شد.
              </p>
            </div>

            {/* Tracking & Ref Details */}
            <div className="rounded-2xl border border-emerald-100 bg-emerald-50/40 p-5 space-y-3 text-right">
              {trackingCode && (
                <div className="flex items-center justify-between border-b border-emerald-100/70 pb-3">
                  <span className="text-xs font-bold text-[#736B63]">کد پیگیری سفارش:</span>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-base sm:text-lg font-black text-[#8E111E]">
                      {trackingCode}
                    </span>
                    <button
                      onClick={copyTracking}
                      className="p-1 text-[#736B63] hover:text-[#1C1816]"
                      title="کپی کد رهگیری"
                    >
                      {copied ? <Check size={16} className="text-emerald-600" /> : <Copy size={16} />}
                    </button>
                  </div>
                </div>
              )}

              {ref && (
                <div className="flex items-center justify-between border-b border-emerald-100/70 pb-3">
                  <span className="text-xs font-bold text-[#736B63]">شماره ارجاع بانک (RefID):</span>
                  <span className="font-mono text-sm font-bold text-[#1C1816]">{ref}</span>
                </div>
              )}

              {trackId && (
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-[#736B63]">شناسه پرداخت درگاه:</span>
                  <span className="font-mono text-xs font-bold text-[#736B63]">{trackId}</span>
                </div>
              )}
            </div>

            <div className="pt-4 flex flex-col sm:flex-row gap-3">
              <Link
                href="/account"
                className="flex-1 rounded-2xl bg-[#8E111E] py-4 text-center text-sm font-black text-white hover:bg-[#720C17] shadow-lg shadow-[#8E111E]/20 transition-transform active:scale-95"
              >
                مشاهده سفارش در پنل کاربری
              </Link>
              <Link
                href={`/products`}
                className="flex-1 rounded-2xl border border-[#E7E3DC] bg-white py-4 text-center text-sm font-bold text-[#1C1816] hover:bg-[#FAF8F5]"
              >
                بازگشت به فروشگاه
              </Link>
            </div>
          </>
        ) : (
          <>
            <div className="mx-auto grid size-20 place-items-center rounded-full bg-rose-50 text-rose-600 ring-8 ring-rose-50/50">
              <XCircle size={44} />
            </div>

            <div className="space-y-2">
              <span className="inline-block rounded-full bg-rose-100/80 px-4 py-1 text-xs font-black text-rose-800">
                {needsReview ? "نیازمند بررسی بانکی" : "پرداخت ناموفق"}
              </span>
              <h1 className="text-2xl sm:text-3xl font-black text-[#1C1816]">{needsReview ? verified ? "پرداخت تأیید شد" : "پرداخت نیازمند بررسی است" : "پرداخت انجام نشد"}</h1>
              <p className="text-sm text-[#736B63]">
                {needsReview ? verified ? "پرداخت شما با موفقیت تأیید شده است. ثبت نهایی سفارش در حال انجام است و نیازی به پرداخت مجدد نیست." : "وضعیت پرداخت شما در حال بررسی است. لطفاً تا مشخص شدن نتیجه، مجدداً پرداخت نکنید." : "پرداخت تأیید نشد. اقلام سبد خرید شما محفوظ است."}
              </p>
            </div>



            <div className="pt-4 flex flex-col sm:flex-row gap-3">
              <Link
                href="/account"
                className="flex-1 rounded-2xl bg-[#8E111E] py-4 text-center text-sm font-black text-white hover:bg-[#720C17]"
              >
                مشاهده سفارش‌های من
              </Link>
              {needsReview ? <Link className="flex-1 py-4 text-sm" href="/contact">ارتباط با پشتیبانی</Link> : <Link
                href="/checkout"
                className="flex-1 rounded-2xl border border-[#E7E3DC] bg-white py-4 text-center text-sm font-bold text-[#1C1816] hover:bg-[#FAF8F5]"
              >
                بازگشت به سبد خرید
              </Link>}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
