import Link from "next/link";
export const metadata = { robots: { index: false, follow: false } };
import { paymentReport, states, financialColumns, groupLabel } from "@/lib/payment-report";
import { notFound } from "next/navigation";

export const dynamic = "force-dynamic";
const num = (n:string|number)=>BigInt(n).toLocaleString("fa-IR");
const outcomes:Record<string,string>={resolved:"ثبت سفارش تأیید شد",review:"در انتظار بررسی",rejected:"تأیید نشد",error:"خطای پردازش",claimed:"بررسی آغاز شد",gateway_unavailable:"خطای ارتباط با درگاه"};
const date = (v:string)=>v ? new Date(v).toLocaleString("fa-IR",{timeZone:"Asia/Tehran"}) : "نامشخص";
export default async function Payments({searchParams}:{searchParams:Promise<Record<string,string|string[]|undefined>>}) {
  const q = new URLSearchParams();
  for(const [k,v] of Object.entries(await searchParams)) if(typeof v==="string") q.set(k,v);
  const r = await paymentReport(q);
  if(!r) notFound();
  const link = (n:number)=>{const copy=new URLSearchParams(q);copy.set("page",String(n));return "?"+copy};
  const fields: Record<string,Record<string,string>> = {
    provider:{zibal:"زیبال",zarinpal:"زرین‌پال"}, mode:{retail:"تکی",wholesale:"عمده"},status:states,
    view:{refund:"ارجاع بررسی استرداد",missing:"تأییدشده بدون سفارش",linked:"سفارش منطبق",unlinked:"بدون سفارش",issue:"مغایرت‌ها"}
  };
  return <main dir="rtl" className="mx-auto max-w-6xl space-y-5 p-4 text-sm wrap-anywhere">
    <Link href="/akma-secret-admin" className="underline">بازگشت به پنل مدیریت</Link>
    <h1 className="text-2xl font-bold">مدیریت پرداخت‌ها</h1>
    <Link className="underline" href="/admin/payments/incidents">هشدارهای مالی جاری و تاریخچه رفع مغایرت‌ها</Link>
    <p>بررسی خودکار پرداخت‌ها · {!r.health ? "هنوز اجرایی ثبت نشده" :
      r.health.failures || r.health.stale ? "نیازمند بررسی" : "فعال"}
      {r.health && <> · آخرین اجرای موفق {date(r.health.succeeded)} · بررسی‌شده {num(r.health.examined)} · موفق {num(r.health.resolved)} · خطا {num(r.health.errors)}
        <br/>آخرین تلاش {date(r.health.attempted)} · زمان پردازش {num(r.health.elapsed_ms)} میلی‌ثانیه · خطای ارتباط با درگاه {num(r.health.gateway_errors)}
        <br/>تلاش‌های بلاتکلیف {num(r.health.backlog)} · قدیمی‌ترین مورد {date(r.health.oldest)} · اجراهای ناموفق متوالی {num(r.health.failures)}</>}</p>
    <form className="flex flex-wrap gap-3 [&>*]:max-w-full [&>*]:rounded-lg [&>*]:border [&>*]:p-2">
      <input type="search" name="q" maxLength={100} defaultValue={q.get("q")||""} placeholder="نام، موبایل، تراکنش، مرجع یا سفارش" className="min-w-0 grow"/>
      {Object.entries(fields).map(([k,options])=><select key={k} name={k} defaultValue={q.get(k)||""}>
        <option value="">{({provider:"همه درگاه‌ها",mode:"همه خریدها",status:"همه وضعیت‌ها",view:"همه سفارش‌ها"} as Record<string,string>)[k]}</option>
        {Object.entries(options).map(([v,t])=><option key={v} value={v}>{t}</option>)}</select>)}
      <label>ثبت تراکنش از <input name="from" type="date" defaultValue={q.get("from")||""}/></label>
      <label>تا <input name="to" type="date" defaultValue={q.get("to")||""}/></label>
      <button className="bg-slate-900 text-white">اعمال فیلتر</button>
    </form>
    <h2 className="font-bold">گزارش مغایرت‌های مالی</h2>
    <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
      {Object.entries({paid_orders:"سفارش پرداخت‌شده",unproven:"سفارش بدون شواهد منطبق",recovered:"بازیابی‌شده",referrals:"ارجاع بررسی استرداد",mismatches:"مغایرت مبلغ یا مرجع",verified:"دارای شواهد تأیید",matched:"منطبق با سفارش",missing:"تأییدشده بدون سفارش",pending:"در انتظار",review:"نیازمند بررسی",failed:"ناموفق",duplicates:"تکراری",total:"کل تلاش‌ها"}).map(([k,v])=>
        <div key={k} className="rounded-xl border p-3">{v}<strong className="block text-xl">{num(r[k])}</strong></div>)}
    </div>
    <p>مبلغ تلاش‌های دارای شواهد تأیید با احتساب پرداخت‌های تکراری <b>{num(r.verified_amount)} تومان</b> است. اطلاعات تسویه، واریز بانکی، کارمزد و استرداد در این گزارش موجود نیست.</p>
    <h3 className="font-bold">تطبیق به تفکیک درگاه و نوع خرید</h3>
    <p>جمع سفارش‌های پرداخت‌شده {num(r.order_total)} تومان است. تاریخ مبنا برای تلاش‌ها زمان ثبت و برای سفارش‌ها زمان پرداخت یا در صورت نبود آن زمان ثبت سفارش است. فیلتر وضعیت یا نوع مغایرت، سفارش‌ها را به تلاش‌های انتخاب‌شده محدود می‌کند.</p>
    <p>درگاه سفارش فقط با یک پرداخت منطبق مشخص می‌شود. بازیابی از زمان ثبت منشأ نهایی‌سازی در سامانه شمرده می‌شود.</p>
    <div className="grid gap-3 md:grid-cols-2">
      {r.breakdown.map((row:Record<string,string>,index:number)=><section className="space-y-2 rounded-xl border p-4" key={index}>
        <h4 className="font-bold">{groupLabel(row.provider)} · {groupLabel(row.mode)}</h4>
        <dl>{Object.entries(financialColumns).map(([k,label])=><div key={k} className="flex flex-wrap justify-between gap-2"><dt>{label}</dt><dd>{num(row[k])}</dd></div>)}</dl>
      </section>)}
    </div>
    <a className="block underline" href={"/api/admin/payments/export?"+q+"&summary=1"}>دریافت CSV گزارش تجمیعی تمام صفحات</a>
    <a className="underline" href={"/api/admin/payments/export?"+q}>دریافت CSV همین صفحه</a>
    {r.entries.map((a:Record<string,string>)=><article key={a.id} className="space-y-2 rounded-xl border p-4 wrap-anywhere">
      <div className="flex flex-wrap justify-between gap-2 font-bold"><span>{a.customer} · {a.phone}</span><span>{num(a.amount)} تومان</span>
      <span className={a.evidence && a.linked?"text-green-700":"text-amber-800"}>{states[a.status]||a.status} · {a.evidence?"دارای شواهد تأیید":"شواهد ناکافی"}</span></div>
      <p>{fields.mode[a.mode]||"نامشخص"} · {fields.provider[a.provider]||a.provider} · سفارش {a.tracking_code||"ثبت نشده"} · زمان پرداخت {date(a.paid_at)}</p>
      <details><summary>مشاهده جزئیات تراکنش</summary>
      <p>شناسه <bdi>{a.track_id}</bdi> · مرجع <bdi>{a.verified_ref||"—"}</bdi></p>
      <p>ثبت {date(a.created_at)} · آخرین تغییر {date(a.updated_at)}</p>
      <p>تلاش خودکار {num(a.tries||0)} · آخرین بررسی {date(a.checked_at)} · نتیجه {outcomes[a.outcome]||"—"}</p>
      {a.recovered && a.linked && a.evidence && <p>سفارش بازیابی شده است.</p>}
      {a.reason && <p>کد بررسی <bdi>{a.reason}</bdi></p>}</details>
    <Link className="underline" href={"/admin/payments/"+a.id}>سبد اولیه، تاریخچه و اقدامات مدیریتی</Link>
    </article>)}
    <nav className="flex justify-center gap-6">{r.page>1 && <a href={link(r.page-1)}>قبلی</a>} صفحه {num(r.page)} {r.page*25<Number(r.total)&&<a href={link(r.page+1)}>بعدی</a>}</nav>
  </main>
}
