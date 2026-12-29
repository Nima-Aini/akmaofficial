import { verifyIntentPayment } from '../src/lib/paid-checkout.ts';

const due = `SELECT a.id,a.checkout_intent_id,a.provider,a.track_id,a.status,i.expires_at<=now() AS expired
  FROM payment_attempts a JOIN checkout_intents i ON i.id=a.checkout_intent_id
  LEFT JOIN payment_rechecks r ON r.attempt_id=a.id
  WHERE i.recovery_v1 IS TRUE AND ($2::integer IS NULL OR a.id=$2) AND a.order_id IS NULL AND a.provider IN ('zibal','zarinpal') AND trim(a.track_id)<>''
    AND i.status IN ('pending','expired','paid')
    AND (a.status='pending' OR (a.status='needs_reconciliation'
      AND (a.raw_gateway_response->>'reason'='finalization_failed'
        OR (a.raw_gateway_response->>'reason'='late_payment' AND i.status='paid' AND i.order_id IS NOT NULL))))
    AND a.created_at < now()-interval '2 minutes'
    AND (r.next_check IS NULL OR r.next_check<=now())
  ORDER BY (a.status='needs_reconciliation') DESC,coalesce(r.next_check,a.created_at),a.id
  LIMIT $1`;

// Caller owns a dedicated connection and must destroy it to release the session lock.
export async function runPaymentBatch(client,{apply=false,verify,attemptId=null}={}) {
  if(attemptId!==null && (!Number.isSafeInteger(attemptId)||attemptId<1||attemptId>2147483647))
    throw new Error("Invalid payment attempt selector");
  if(verify && (process.env.AKMA_INTEGRATION_TEST!=="1" || process.env.AKMA_TEST_TRANSPORT!=="mock" ||
      process.env.NODE_ENV==="production")) throw new Error("Test transport disabled");
  const size = Math.min(10, Math.max(1,parseInt(process.env.AKMA_PAYMENT_BATCH,10)||3));
  if (process.env.AKMA_INTENT_WORKER !== 'active' || !apply) {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    try {
      await client.query("SET LOCAL statement_timeout='10s'");
      const {rows}=await client.query(due,[size,attemptId]);
      const candidates=rows.map(({id,provider,status,expired})=>({id,provider,status,expired}));
      return {dryRun:true,candidatesInBatch:candidates.length,candidates};
    } finally { await client.query("ROLLBACK"); }
  }
  const lock=await client.query('SELECT pg_try_advisory_lock(17104,1822) AS acquired');
  if (!lock.rows[0].acquired) return {busy:true};
  const start=Date.now();
  if(attemptId===null) await client.query(`INSERT INTO payment_worker_health(singleton,failures) VALUES(true,1)
    ON CONFLICT(singleton) DO UPDATE SET attempted=now(), failures=payment_worker_health.failures+1`);
  let examined=0,resolved=0,errors=0;
  const {rows}=await client.query(due,[size,attemptId]);
  for(const a of rows) {
    if(Date.now()-start>40000) break;
    const claim=await client.query(`WITH ticket AS (
      INSERT INTO payment_rechecks(attempt_id,tries,next_check)
      SELECT id,1,now()+interval '2 minutes' FROM payment_attempts
      WHERE id=$1 AND EXISTS (SELECT 1 FROM checkout_intents i
        WHERE i.id=payment_attempts.checkout_intent_id AND i.recovery_v1 IS TRUE)
        AND order_id IS NULL AND status IN ('pending','needs_reconciliation')
      ON CONFLICT(attempt_id) DO UPDATE SET tries=payment_rechecks.tries+1,
        checked_at=now(),outcome='claimed',next_check=now()+interval '2 minutes'
      WHERE payment_rechecks.next_check<=now() RETURNING attempt_id,tries
    ) INSERT INTO payment_check_events(attempt_id,sequence)
      SELECT attempt_id,tries FROM ticket RETURNING sequence`,[a.id]);
    if(!claim.rowCount) continue;
    const n=claim.rows[0].sequence;
    examined++;
    let outcome='error';
    try {
      const result=await verifyIntentPayment(a.checkout_intent_id,a.track_id,a.provider,verify,attemptId!==null,true);
      if(result.gatewayUnavailable){
        errors++;
        outcome="gateway_unavailable";
      } else outcome=result.success?'resolved':result.needsReconciliation?'review':'rejected';
    } catch { errors++; }
    if(outcome==='resolved') resolved++;
    const delay=Math.round(Math.min(21600,60*2**Math.min(n-1,9))*(1+Math.random()*0.2));
    await client.query(`WITH saved AS (
      UPDATE payment_rechecks SET outcome=$3,next_check=now()+$4::integer*interval '1 second'
      WHERE attempt_id=$1 AND tries=$2 RETURNING attempt_id
    ) UPDATE payment_check_events SET finished=now(),outcome=$3
      WHERE attempt_id=$1 AND sequence=$2`,[a.id,n,outcome,delay]);
  }
  // One snapshot for both transitions. Never write financial rows here.
  await client.query(`WITH current_issues AS MATERIALIZED (
      SELECT c.* FROM payment_current_issues c WHERE c.subject='worker' OR EXISTS (
        SELECT 1 FROM payment_attempts a JOIN checkout_intents i ON i.id=a.checkout_intent_id
        WHERE i.recovery_v1 IS TRUE AND ((c.subject='attempt' AND a.id=c.subject_id)
          OR (c.subject='order' AND a.order_id=c.subject_id)))),
    closed AS (
      UPDATE payment_incidents p SET resolved_at=now() WHERE resolved_at IS NULL
      AND (p.subject='worker' OR EXISTS (
        SELECT 1 FROM payment_attempts a JOIN checkout_intents i ON i.id=a.checkout_intent_id
        WHERE i.recovery_v1 IS TRUE AND ((p.subject='attempt' AND a.id=p.subject_id)
          OR (p.subject='order' AND a.order_id=p.subject_id))))
      AND NOT EXISTS (SELECT 1 FROM current_issues c WHERE
        (c.subject,c.subject_id,c.kind)=(p.subject,p.subject_id,p.kind))
    )
    INSERT INTO payment_incidents(subject,subject_id,kind)
    SELECT subject,subject_id,kind FROM current_issues
    ON CONFLICT DO NOTHING`);
  // A run is only complete after incident persistence succeeds.
  if(attemptId===null) await client.query(`UPDATE payment_worker_health SET examined=$1,resolved=$2,errors=$3,
    elapsed_ms=$4,failures=CASE WHEN $3=0 THEN 0 ELSE failures END,
    succeeded=CASE WHEN $3=0 THEN now() ELSE succeeded END WHERE singleton`,
    [examined,resolved,errors,Date.now()-start]);
  return {examined,resolved,errors};
}
