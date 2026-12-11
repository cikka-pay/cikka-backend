/**
 * Create the first KYC portal user.
 *   npx ts-node src/scripts/create-kyc-admin.ts --email ops@cikka.club --name "Ops Lead" [--role KYC_ADMIN]
 * Prints a one-time temporary password. TOTP is enrolled on first sign-in.
 */
import "dotenv/config";
import { prisma } from "../config/prisma";
import { generateTempPassword, hashPassword, KYC_ROLES, KycRole } from "../kyc/portalAuth";

function arg(name: string) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

async function main() {
  const email = (arg("email") || "").trim().toLowerCase();
  const name = (arg("name") || "").trim();
  const role = (arg("role") || "KYC_ADMIN") as KycRole;
  if (!email || !name || !KYC_ROLES.includes(role)) {
    console.error('Usage: --email <email> --name "<name>" [--role KYC_ADMIN|KYC_REVIEWER|KYC_VIEWER]');
    process.exit(1);
  }
  if (await prisma.kycPortalUser.findUnique({ where: { email } })) {
    console.error(`A portal user with ${email} already exists.`);
    process.exit(1);
  }
  const tempPassword = generateTempPassword();
  await prisma.kycPortalUser.create({ data: { email, name, role, passwordHash: await hashPassword(tempPassword) } });
  console.log(`Created ${role} ${email}\nTemporary password: ${tempPassword}\nSign in at the portal and scan the QR code to enrol TOTP.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
