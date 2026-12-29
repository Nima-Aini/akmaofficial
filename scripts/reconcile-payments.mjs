import 'dotenv/config';
import { pool } from '../src/db/index.ts';
import { runPaymentBatch } from './payment-batch.mjs';

async function main(){
  const client=await pool.connect();
  try {
    const report=await runPaymentBatch(client,{apply:process.argv.includes("--apply")});
    console.log(JSON.stringify(report));
    if(report.errors) process.exitCode=1;
  } finally { client.release(true); }
}
main().catch(()=>{console.error('Payment check failed');process.exitCode=1;})
  .finally(async()=>{await pool?.end();});
