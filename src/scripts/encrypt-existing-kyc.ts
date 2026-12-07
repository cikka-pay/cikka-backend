/**
 * One-off backfill: encrypt existing plaintext KYC fields (FIN-050).
 *
 * Re-saves each row through the extended Prisma client, whose query extension encrypts
 * panNumber / signatoryPersonalPan / signatoryAadhaar / bankAccountNumber / pan and the
 * raw KYC JSON payloads. Already-encrypted values are left untouched, so it is safe to
 * re-run. Requires FIELD_ENCRYPTION_KEY.
 *
 *   FIELD_ENCRYPTION_KEY=... npx tsx src/scripts/encrypt-existing-kyc.ts
 */
import "dotenv/config";
import { prisma } from "../config/prisma";
import { isEncrypted } from "../utils/fieldEncryption";

async function main() {
  if (!process.env.FIELD_ENCRYPTION_KEY) {
    throw new Error("Set FIELD_ENCRYPTION_KEY before running the backfill.");
  }

  // Note: reads come back decrypted, so we re-write the plaintext values and the
  // extension encrypts them. Rows are skipped when nothing sensitive is present.
  let users = 0;
  for (const u of await prisma.user.findMany({ where: { panNumber: { not: null } }, select: { id: true, panNumber: true } })) {
    await prisma.user.update({ where: { id: u.id }, data: { panNumber: u.panNumber } });
    users++;
  }

  let onboardings = 0;
  for (const o of await prisma.sellerOnboarding.findMany({
    select: {
      id: true,
      panNumber: true,
      signatoryPersonalPan: true,
      signatoryAadhaar: true,
      bankAccountNumber: true,
      panData: true,
      bankData: true,
    },
  })) {
    await prisma.sellerOnboarding.update({
      where: { id: o.id },
      data: {
        panNumber: o.panNumber ?? undefined,
        signatoryPersonalPan: o.signatoryPersonalPan ?? undefined,
        signatoryAadhaar: o.signatoryAadhaar ?? undefined,
        bankAccountNumber: o.bankAccountNumber ?? undefined,
        panData: (o.panData ?? undefined) as any,
        bankData: (o.bankData ?? undefined) as any,
      },
    });
    onboardings++;
  }

  let panRecords = 0;
  for (const p of await prisma.panVerificationRecord.findMany({ select: { id: true, pan: true, rawResponse: true } })) {
    await prisma.panVerificationRecord.update({
      where: { id: p.id },
      data: { pan: p.pan, rawResponse: (p.rawResponse ?? undefined) as any },
    });
    panRecords++;
  }

  // Sanity check one row
  const sample = await prisma.$queryRawUnsafe<any[]>(
    `SELECT "panNumber" FROM "users" WHERE "panNumber" IS NOT NULL LIMIT 1`
  );
  console.log(
    `[encrypt-existing-kyc] users=${users} onboardings=${onboardings} panRecords=${panRecords}; ` +
      `sample stored encrypted: ${sample[0] ? isEncrypted(sample[0].panNumber) : "n/a"}`
  );
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
