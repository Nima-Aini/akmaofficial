import { pool } from "@/db";
import Link from "next/link";
import type { Metadata } from "next";
import { requireAdmin } from "@/lib/auth";
import { ensureSeeded } from "@/lib/store";
import { AdminLogin } from "./login";
import { AdminPanel } from "./panel";

export const metadata: Metadata = {
  title: "مدیریت",
  robots: { index: false, follow: false },
};

export const dynamic = "force-dynamic";

export default async function AdminPage() {
  await ensureSeeded();
  const authed = await requireAdmin();
  if (!authed) return <AdminLogin />;
  const issues = await pool?.query(`SELECT count(*) AS total FROM payment_attempts
    WHERE status IN ('duplicate_paid','needs_reconciliation') OR (status='paid' AND order_id IS NULL)`)
    .then(result => Number(result.rows[0].total)).catch(() => undefined);
  return <>
    <nav className="mx-auto max-w-7xl px-5 pt-6 lg:px-8" dir="rtl">
      <Link href="/admin/payments" className="card inline-flex flex-wrap items-center gap-3 px-4 py-3 font-bold">
        مدیریت پرداخت‌ها
        {issues === undefined ? <span>شمارش هشدارها در دسترس نیست</span> : issues > 0 &&
          <span role="alert" className="rounded-full bg-rose-100 px-3 py-1 text-sm text-rose-900">
            {issues.toLocaleString("fa-IR")} پرداخت نیازمند بررسی
          </span>}
      </Link>
    </nav>
    <AdminPanel />
  </>;
}
