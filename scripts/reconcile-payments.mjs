import 'dotenv/config';
import { pool } from '../src/db/index.ts';
import { runPaymentBatch } from './payment-batch.mjs';

async function main(){
  const args=process.argv.slice(2);
  const selector=args.find(a=>a.startsWith("--attempt-id="));
  if(args.some(a=>a!=="--apply" && a!==selector) || new Set(args).size!==args.length ||
     (selector && !/^--attempt-id=[1-9][0-9]{0,9}$/.test(selector))) throw new Error("Invalid arguments");
  const attemptId=selector?Number(selector.split("=")[1]):null;
  const client=await pool.connect();
  try {
    const report=await runPaymentBatch(client,{apply:args.includes("--apply"),attemptId});
    console.log(JSON.stringify(report));
    if(report.errors || (attemptId!==null && args.includes("--apply") && report.resolved!==1)) process.exitCode=1;
  } finally { client.release(true); }
}
main().catch(()=>{console.error('Payment check failed');process.exitCode=1;})
  .finally(async()=>{await pool?.end();});
