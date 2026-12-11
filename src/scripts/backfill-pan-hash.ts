/**
 * One-off backfill: compute users.panHash for accounts created before the new PAN onboarding
 * gate, so the "PAN already linked to another account" check also covers older users.
 *
 * - Reads panNumber through the extended Prisma client (comes back decrypted).
 * - Never logs raw PANs (masked only).
 * - If two existing accounts share a PAN, only the OLDEST account gets the hash and the
 *   others are listed for manual review (the unique index would reject them anyway).
 * - Safe to re-run: users that already have a panHash are skipped.
 *
 * Must run with the SAME PAN_HASH_PEPPER / FIELD_ENCRYPTION_KEY as the deployed backend:
 *   npx tsx src/scripts/backfill-pan-hash.ts            (dry run, prints the plan)
 *   npx tsx src/scripts/backfill-pan-hash.ts --apply    (writes panHash)
 */
import "dotenv/config";
import { prisma } from "../config/prisma";
import { hashPan, maskPan } from "../utils/panValidation";

const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

async function main() {
  const apply = process.argv.includes("--apply");
  const users = await prisma.user.findMany({
    where: { panNumber: { not: null }, panHash: null },
    select: { id: true, phone: true, panNumber: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });

  const taken = new Map<string, string>(); // hash -> userId
  const existing = await prisma.user.findMany({ where: { panHash: { not: null } }, select: { id: true, panHash: true } });
  for (const u of existing) if (u.panHash) taken.set(u.panHash, u.id);

  let updated = 0;
  let skippedInvalid = 0;
  const duplicates: string[] = [];

  for (const u of users) {
    const pan = String(u.panNumber || "").trim().toUpperCase();
    if (!PAN_REGEX.test(pan)) {
      skippedInvalid += 1;
      continue;
    }
    const panHash = hashPan(pan);
    const owner = taken.get(panHash);
    if (owner && owner !== u.id) {
      duplicates.push(`${maskPan(pan)}  user=${u.id}  (already on user=${owner})`);
      continue;
    }
    taken.set(panHash, u.id);
    if (apply) await prisma.user.update({ where: { id: u.id }, data: { panHash } });
    updated += 1;
  }

  console.log(`${apply ? "Updated" : "Would update"} ${updated} user(s); skipped ${skippedInvalid} with non-PAN values.`);
  if (duplicates.length) {
    console.log(`\n${duplicates.length} account(s) share a PAN with an older account (left without panHash, review manually):`);
    for (const line of duplicates) console.log(`  ${line}`);
  }
  if (!apply) console.log("\nDry run only. Re-run with --apply to write.");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
