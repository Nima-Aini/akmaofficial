import { handleTorobRequest } from "@/lib/torob/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function POST(req: Request) {
  return handleTorobRequest(req);
}
