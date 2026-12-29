import { pool } from "@/db";
import { requireAdmin,getSessionUsername } from "@/lib/auth";
import { verifyIntentPayment } from "@/lib/paid-checkout";

const reject = (status:number)=>new Response(null,{status,headers:{"Cache-Control":"no-store"}});
export async function POST(req:Request) {
  if(!await requireAdmin()) return reject(401);
  const actor=await getSessionUsername();
  if(!actor || !pool) return reject(403);
  const origin=new URL(process.env.APP_URL || "https://akmaofficial.ir").origin;
  if(req.headers.get("origin")!==origin || !origin.startsWith("https://") ||
    !/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers.get("content-type")||"")) return reject(403);
  if(Number(req.headers.get("content-length")||Infinity)>12000) return reject(413);
  const form=new URLSearchParams(await req.text());
  const id=Number(form.get("id")), action=form.get("action")||"",note=(form.get("note")||"").trim();
  if(!Number.isSafeInteger(id)||id<1||id>2147483647||!["note","refund_review","recover"].includes(action)||
    note.length>800||note.includes("\0")||(action==="note"&&!note)) return reject(400);
  const client=await pool.connect();
  let eventId:string;
  let attempt;
  let committed=false;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(17105,hashtext($1))",[actor]);
    const {rows:[row]}=await client.query(`SELECT EXISTS (
      SELECT 1 FROM checkout_intents i WHERE i.id=payment_attempts.checkout_intent_id AND i.recovery_v1 IS TRUE
    ) AS enrolled,checkout_intent_id,track_id,provider,status,order_id,
      raw_gateway_response->>'reason' reason FROM payment_attempts WHERE id=$1 FOR UPDATE`,[id]);
    if(!row) return reject(404);
    if(!row.enrolled) return reject(409);
    attempt=row;
    if(action==="recover" && (!row.checkout_intent_id || row.order_id || !row.track_id.trim() ||
      !["zibal","zarinpal"].includes(row.provider) || !(row.status==="pending" ||
      (row.status==="needs_reconciliation" && row.reason==="finalization_failed")))) return reject(409);
    const {rows:[limit]}=await client.query(`SELECT
      (SELECT count(*) FROM payment_admin_events WHERE actor=$1 AND created_at>now()-interval '1 minute')>=12
      OR ($3='recover' AND EXISTS (SELECT 1 FROM payment_admin_events WHERE attempt_id=$2
        AND action='recover' AND created_at>now()-interval '1 minute')) blocked`,[actor,id,action]);
    if(limit.blocked) return reject(429);
    const {rows:[event]}=await client.query(`INSERT INTO payment_admin_events(attempt_id,actor,action,note,outcome,finished_at)
      VALUES($1,$2,$3,$4,CASE WHEN $3='recover' THEN 'requested' ELSE 'recorded' END,
      CASE WHEN $3='recover' THEN NULL ELSE now() END) ON CONFLICT DO NOTHING RETURNING id`,[id,actor,action,note]);
    if(!event) return reject(409);
    eventId=event.id;
    await client.query("COMMIT");
    committed=true;
  } finally {
    if(!committed) await client.query("ROLLBACK").catch(()=>{});
    client.release(true);
  }
  if(action==="recover"){
    let outcome="error";
    try {
      const result=await verifyIntentPayment(attempt.checkout_intent_id,attempt.track_id,attempt.provider,undefined,true);
      outcome=result.success?"resolved":result.needsReconciliation?"review":"rejected";
    } catch { outcome="error"; }
    await pool.query("UPDATE payment_admin_events SET outcome=$2,finished_at=now() WHERE id=$1",[eventId,outcome]);
  }
  return new Response(null,{status:303,headers:{Location:"/admin/payments/"+id,"Cache-Control":"no-store"}});
}
