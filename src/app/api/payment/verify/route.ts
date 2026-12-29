import { NextRequest, NextResponse } from "next/server";
import { getOrderByTrackingCode } from "@/lib/store";
import type { PaymentProvider } from "@/lib/payment";
import { paymentResultUrl } from "@/lib/payment-result-url";
import { verifyIntentPayment } from "@/lib/paid-checkout";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const authority = searchParams.get("Authority") || "";
  const zibalTrackId = searchParams.get("trackId") || "";
  const trackId = authority || zibalTrackId;
  const provider: PaymentProvider = authority ? "zarinpal" : "zibal";
  const orderId = searchParams.get("orderId") || "";
  const redirect=(url:string)=>NextResponse.redirect(url,{
    status:req.method==="POST"?303:307,
    headers:{"Cache-Control":"no-store","Referrer-Policy":"no-referrer"}
  });
  if (!trackId.trim() || !orderId.trim() || trackId.length>256 || orderId.length>128 ||
      searchParams.getAll("orderId").length!==1 ||
      searchParams.getAll("Authority").length+searchParams.getAll("trackId").length!==1) {
    return redirect(paymentResultUrl("/checkout", { error:"invalid_track_or_order_id" }));
  }

  const isIntent = /^INT-[0-9a-f-]{36}$/i.test(orderId);
  const intent=isIntent?orderId.slice(4):"";
  const review=()=>redirect(paymentResultUrl("/checkout/result",{
    status:"review",intent,trackingCode:isIntent?"":orderId
  }));
  try {
    // The deployed storefront already uses INT- sessions. Never recreate legacy attempts.
    if(!isIntent) {
      if(await getOrderByTrackingCode(orderId)) return review();
      return redirect(paymentResultUrl("/checkout/result",{
        trackingCode:orderId,status:"failed",error:"verification_not_confirmed"
      }));
    }
    const result=await verifyIntentPayment(intent,trackId,provider);
    if(result.success){
      if("duplicatePaid" in result && result.duplicatePaid) return review();
      const code=isIntent?("trackingCode" in result?result.trackingCode:""):orderId;
      if(!code) return review();
      return redirect(paymentResultUrl("/checkout/result",{trackingCode:code,status:"success",trackId}));
    }
    if("needsReconciliation" in result && result.needsReconciliation) return review();
    return redirect(paymentResultUrl("/checkout/result",{
      trackingCode:isIntent?"":orderId,intent,trackId,provider,status:"failed",error:"verification_not_confirmed"
    }));
  } catch {
    return review();
  }
}

export async function POST(req:NextRequest){ return GET(req); }
