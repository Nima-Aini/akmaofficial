import Link from "next/link";
import {notFound} from "next/navigation";
import {pool} from "@/db";
import {requireAdmin} from "@/lib/auth";
import {states} from "@/lib/payment-report";

export const dynamic="force-dynamic";
export const metadata={robots:{index:false,follow:false}};
const labels:Record<string,string>={recover:"استعلام و بازیابی",refund_review:"ارجاع بررسی استرداد",note:"یادداشت",worker:"بررسی خودکار",
  resolved:"ثبت سفارش تأیید شد",review:"نیازمند بررسی",error:"خطا",recorded:"ثبت شد",requested:"نتیجه ثبت نشده",rejected:"تأیید نشد",claimed:"آغاز بررسی"};
export default async function Detail({params}:{params:Promise<{id:string}>}){
  const id=Number((await params).id);
  if(!await requireAdmin() || !pool || !Number.isSafeInteger(id)||id<1||id>2147483647) notFound();
  const {rows:[a]}=await pool.query(`SELECT a.status,a.provider,a.amount,a.track_id,a.verified_ref,
    a.raw_gateway_response->>'reason' reason,i.order_data->'items' items,i.id AS intent,i.recovery_v1,
    o.tracking_code,o.total_amount,o.payment_status,o.status AS order_status,
    EXISTS(SELECT 1 FROM payment_admin_events e WHERE e.attempt_id=a.id AND e.action='refund_review') referred
    FROM payment_attempts a LEFT JOIN checkout_intents i ON i.id=a.checkout_intent_id
    LEFT JOIN orders o ON o.id=a.order_id WHERE a.id=$1`,[id]);
  if(!a) notFound();
  const {rows}=await pool.query(`SELECT actor,action,note,created_at,outcome FROM payment_admin_events WHERE attempt_id=$1
    UNION ALL SELECT 'سیستم','worker','',started,outcome FROM payment_check_events WHERE attempt_id=$1
    ORDER BY created_at DESC LIMIT 100`,[id]);
  const eligible=a.intent && !a.tracking_code && (a.status==="pending" ||
    (a.status==="needs_reconciliation" && a.reason==="finalization_failed"));
  return <main dir="rtl" className="mx-auto max-w-3xl space-y-5 p-5 wrap-anywhere">
    <Link href="/admin/payments">بازگشت به مدیریت پرداخت‌ها</Link>
    <h1 className="text-xl font-bold">جزئیات تراکنش · {states[a.status]||a.status}</h1>
    {a.reason==="snapshot_invalid" && <p role="alert">اطلاعات سبد اولیه ناسازگار است. شواهد پرداخت حفظ شد و ثبت خودکار سفارش متوقف شده است.</p>}
    <p>{a.provider} · <bdi>{a.track_id}</bdi> · مرجع {a.verified_ref||"نامشخص"} · {BigInt(a.amount).toLocaleString("fa-IR")} تومان</p>
    {a.tracking_code && <p>سفارش {a.tracking_code} · {a.order_status} · {a.payment_status} · {BigInt(a.total_amount).toLocaleString("fa-IR")} تومان</p>}
    <details><summary>سبد خرید اولیه</summary>
      {Array.isArray(a.items)?a.items.map((item:{productName:string;quantity:number;price:number},index:number)=>
        <p key={index}>{item?.productName} · {Number(item?.quantity).toLocaleString("fa-IR")} عدد · قیمت واحد {Number(item?.price).toLocaleString("fa-IR")} تومان</p>):"سبد اولیه در دسترس نیست"}
    </details>
    {a.recovery_v1 && <form method="post" action="/api/admin/payments/action" className="flex flex-wrap gap-3 [&>button]:rounded-lg [&>button]:border [&>button]:p-3">
      <input type="hidden" name="id" value={id}/>
      <textarea name="note" maxLength={800} className="w-full rounded-lg border p-3" placeholder="یادداشت مدیریتی بدون اطلاعات حساس بانکی"/>
      <button name="action" value="note">ثبت یادداشت مدیریتی</button>
      {eligible && <button name="action" value="recover">استعلام مجدد و بازیابی سفارش پس از تأیید</button>}
      {a.referred?<p>برای بررسی استرداد ارجاع شده است.</p>:<button name="action" value="refund_review">ارجاع برای بررسی استرداد وجه</button>}
    </form>}
    <p>ارجاع برای بررسی باعث انتقال وجه نمی‌شود.</p>
    <h2 className="font-bold">تاریخچه بررسی‌ها · حداکثر ۱۰۰ مورد اخیر</h2>
    {rows.map((event,index)=><article key={index} className="rounded-xl border p-3">
      {new Date(event.created_at).toLocaleString("fa-IR",{timeZone:"Asia/Tehran"})} · {event.actor} · {labels[event.action]} · {labels[event.outcome]||event.outcome}
      <p>{event.note}</p></article>)}
  </main>
}
