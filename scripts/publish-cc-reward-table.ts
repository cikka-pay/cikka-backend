/**
 * One-time: switch ALL Cikka Pay rewards (credit card AND utility bills) to the official table
 * (11 slabs, cashback + CI Points scale with the amount, max 2 rewarded payments under ₹50).
 *
 * Goes through the normal versioned publish flow, so it shows up in Founder Note's
 * version history/audit and can be rolled back from there. Cikka Mall is untouched.
 *
 *   npx tsx scripts/publish-cc-reward-table.ts            # dry run: prints the change + sample rewards
 *   npx tsx scripts/publish-cc-reward-table.ts --publish  # publishes it as a new version
 *
 * Refuses to run if someone has an unpublished draft open (it would overwrite their work).
 */
import "dotenv/config";
import { prisma } from "../src/config/prisma";
import { RewardsConfigService } from "../src/services/rewardsConfig.service";
import { CIKKA_PAY_TABLE_CHANNEL, validateRewardConfig } from "../src/rewards/rewardConfig.schema";
import { calcPayRewards } from "../src/rewards/rewardCalc";

const PUBLISH = process.argv.includes("--publish");
const actor = { id: "script:publish-cc-reward-table", email: "script@cikka.local", role: "SUPER_ADMIN" };
const SAMPLES = [5, 10, 10.5, 30, 50, 75, 100, 500, 1000, 3000, 5000, 5667, 10000, 20000, 40000, 60000, 90000, 100000, 150000, 250000];

async function main() {
  // Dry run must not write anything: read the published version directly (init() can seed v1).
  let live;
  let meta: { version: number };
  if (PUBLISH) {
    await RewardsConfigService.init();
    live = RewardsConfigService.current();
    meta = RewardsConfigService.currentMeta();
  } else {
    const row = await prisma.rewardConfigVersion.findFirst({ where: { status: "PUBLISHED" }, orderBy: { version: "desc" } });
    const parsed = row ? validateRewardConfig(row.config) : null;
    if (!row || !parsed?.ok) throw new Error("No valid published reward config found in this database.");
    live = parsed.config;
    meta = { version: row.version };
  }

  const next = JSON.parse(JSON.stringify(live));
  next.pay.creditCard = JSON.parse(JSON.stringify(CIKKA_PAY_TABLE_CHANNEL));
  next.pay.utility = JSON.parse(JSON.stringify(CIKKA_PAY_TABLE_CHANNEL));
  const v = validateRewardConfig(next);
  if (!v.ok) throw new Error(`New config is invalid:\n${v.errors.join("\n")}`);

  for (const cat of ["credit_card", "utility"] as const) {
    console.log(`\nLive config: v${meta.version}. ${cat} rewards before → after:`);
    console.log("  Amount ₹      | before cashback / points | after cashback / points");
    for (const amt of SAMPLES) {
      const a = calcPayRewards(live, amt, cat);
      const b = calcPayRewards(v.config, amt, cat);
      console.log(
        `  ${String(amt).padEnd(13)} | ₹${String(a.cashbackEarned).padEnd(5)} / ${String(a.ciPointsEarned).padEnd(15)} | ₹${b.cashbackEarned} / ${b.ciPointsEarned}`
      );
    }
  }

  if (!PUBLISH) {
    console.log("\nDry run only. Re-run with --publish to apply.");
    return;
  }

  const openDraft = await prisma.rewardConfigVersion.findFirst({ where: { status: "DRAFT" } });
  if (openDraft) {
    throw new Error(`Draft v${openDraft.version} is open in Founder Note. Publish or discard it first, then re-run.`);
  }

  const draft = await RewardsConfigService.createDraft(actor);
  await RewardsConfigService.updateDraft(actor, draft.id, v.config, "Cikka Pay (credit card + utility): official 11-slab reward table (scaled cashback + CI Points)");
  const published = await RewardsConfigService.publish(actor, draft.id, {
    changeNote: "Cikka Pay (credit card + utility): official 11-slab reward table (scaled cashback + CI Points)",
  });
  console.log(`\n✅ Published as v${(published as any)?.version ?? draft.version}. Cikka Mall unchanged.`);
}

main()
  .catch((err) => {
    console.error("❌", err?.message || err, err?.details ? `\n${JSON.stringify(err.details, null, 2)}` : "");
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    process.exit();
  });
