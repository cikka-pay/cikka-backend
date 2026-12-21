import cron from "node-cron";
import { sweepExternalProductImages } from "../services/imageRehost.service";

/** Every 30 minutes: copy product photos that still point at a seller's own link into Cikka storage. */
export function initImageRehostCron() {
  console.log("⏱️  [Image Rehost Cron] copying outside product photos into Cikka storage (every 30 min)");
  return cron.schedule("7,37 * * * *", async () => {
    try {
      const r = await sweepExternalProductImages();
      if (r.checked) console.log("[Image Rehost Cron]", JSON.stringify(r));
    } catch (err: any) {
      console.error("[Image Rehost Cron Error]:", err.message || err);
    }
  });
}
