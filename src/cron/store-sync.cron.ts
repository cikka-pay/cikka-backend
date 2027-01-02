import cron from "node-cron";
import { retryStorePushes, syncAllStores } from "../services/storeSync.service";
import "../services/shopifyStore.adapter";
import "../services/woocommerce.service";

/** Retries unsent store orders, and re-reads connected stores in case a webhook was missed. */
export function initStoreSyncCron() {
  cron.schedule("*/5 * * * *", () => {
    retryStorePushes().catch((e) => console.warn("[StoreSync] push retry failed:", e?.message));
  });
  cron.schedule("17,47 * * * *", () => {
    syncAllStores().catch((e) => console.warn("[StoreSync] periodic sync failed:", e?.message));
  });
}
