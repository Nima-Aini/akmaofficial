import { csvCell, paymentReport, states } from "@/lib/payment-report";
export async function GET(req:Request) {
  const report=await paymentReport(new URL(req.url).searchParams);
  if(!report) return new Response(null,{status:401});
  const rows=[["درگاه","شناسه","مرجع","مبلغ تلاش به تومان","وضعیت","شواهد تأیید","سفارش","زمان ثبت"],
    ...report.entries.map((a:Record<string,string>)=>[a.provider,a.track_id,a.verified_ref,a.amount,states[a.status]||a.status,a.evidence?"دارد":"ندارد",a.tracking_code,a.created_at])];
  return new Response("\uFEFF"+rows.map(row=>row.map(csvCell).join(",")).join("\r\n"),{headers:{
    "Content-Type":"text/csv; charset=utf-8","Cache-Control":"private, no-store","Content-Disposition":"attachment; filename=payments.csv"
  }});
}
