import Link from "next/link";
import {notFound} from "next/navigation";
import {pool} from "@/db";
import {requireAdmin} from "@/lib/auth";

export const dynamic="force-dynamic";
export const metadata={robots:{index:false,follow:false}};
const labels:Record<string,string>={
  duplicate:"پرداخت تکراری شناسایی شد.",
  amount_or_reference_mismatch:"مبلغ یا شماره مرجع با اطلاعات مورد انتظار مطابقت ندارد.",
  reference_conflict:"شماره مرجع قبلاً استفاده شده است.",
  missing_order:"پرداخت تأیید شده اما سفارش ثبت نشده است.",
  broken_link:"ارتباط پرداخت با سفارش یا شواهد تأیید ناقص است.",
  finalization:"ثبت نهایی سفارش به بررسی نیاز دارد.",
  overdue:"نتیجه پرداخت پس از مهلت بررسی مشخص نشده است.",
  review:"تراکنش بانکی نیازمند بررسی است.",
  missing_evidence:"سفارش پرداخت‌شده فاقد شواهد منطبق است.",
  unhealthy:"سرویس بررسی خودکار پرداخت‌ها با اختلال مواجه شده است."
};
const date=(v:Date)=>v.toLocaleString("fa-IR",{timeZone:"Asia/Tehran"});
export default async function Incidents({searchParams}:{searchParams:Promise<{page?:string;history?:string}>}){
  if(!await requireAdmin() || !pool) notFound();
  const q=await searchParams;
  const page=Math.min(1000000,Math.max(1,Math.trunc(Number(q.page))||1));
  const history=q.history==="1";
  const source=history?
    "SELECT subject,subject_id,kind,opened_at,resolved_at,id FROM payment_incidents":
    `SELECT c.*,p.opened_at,p.resolved_at,p.id FROM payment_current_issues c
      LEFT JOIN payment_incidents p ON (p.subject,p.subject_id,p.kind)=(c.subject,c.subject_id,c.kind)
      AND p.resolved_at IS NULL`;
  const {rows}=await pool.query(`SELECT t.*,o.tracking_code FROM (${source}) t
    LEFT JOIN orders o ON t.subject='order' AND o.id=t.subject_id
    ORDER BY t.id DESC NULLS FIRST,t.subject,t.subject_id LIMIT 26 OFFSET $1`,[(page-1)*25]);
  const href=(n:number)=>"?history="+Number(history)+"&page="+n;
  return <main dir="rtl" className="mx-auto max-w-3xl space-y-4 p-5">
    <Link href="/admin/payments">بازگشت به مدیریت پرداخت‌ها</Link>
    <h1 className="text-xl font-bold">{history?"تاریخچه هشدارهای ثبت‌شده":"هشدارهای مالی جاری"}</h1>
    <Link className="underline" href={"?history="+Number(!history)}>{history?"هشدارهای جاری":"تاریخچه هشدارها"}</Link>
    <p>تاریخچه در هر اجرای فعال سرویس به‌روز می‌شود. نبود شواهد محلی به معنی عدم پرداخت نیست.</p>
    {!rows.length && <p>موردی در این صفحه نیست.</p>}
    {rows.slice(0,25).map((a,index)=><article key={index} className="space-y-2 rounded-xl border p-4">
      <strong>{labels[a.kind]||a.kind}</strong>
      {a.subject==="attempt" && <p><Link className="underline" href={"/admin/payments/"+a.subject_id}>بررسی تراکنش {a.subject_id.toLocaleString("fa-IR")}</Link></p>}
      {a.subject==="order" && <p>سفارش <bdi>{a.tracking_code}</bdi></p>}
      <p>{a.opened_at?"ثبت "+date(a.opened_at):"در انتظار ثبت در تاریخچه"} {a.resolved_at && " · رفع "+date(a.resolved_at)}</p>
    </article>)}
    <nav className="flex justify-between">{page>1 && <Link href={href(page-1)}>قبلی</Link>}{rows.length>25 && <Link href={href(page+1)}>بعدی</Link>}</nav>
  </main>;
}
