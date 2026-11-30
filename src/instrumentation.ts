export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.TOROB_WEBHOOK_ENABLED === "true") {
    const { startTorobWorker } = await import("./lib/torob/webhook");
    startTorobWorker();
  }
}
