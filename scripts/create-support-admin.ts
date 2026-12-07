import "dotenv/config";
import bcrypt from "bcryptjs";
import { PrismaClient } from "../src/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";

/**
 * Create (or reset the password of) a Support CRM admin.
 *
 * Usage:
 *   SUPPORT_ADMIN_EMAIL=support@cikka.club \
 *   SUPPORT_ADMIN_PASSWORD='<strong password>' \
 *   SUPPORT_ADMIN_NAME='Cikka Support Lead' \
 *   SUPPORT_ADMIN_ROLE=SUPER_ADMIN \
 *   npm run create-support-admin
 *
 * Roles: SUPER_ADMIN | SUPPORT_LEAD | SUPPORT_AGENT | SUPPORT_VIEWER
 */
const ROLES = ["SUPER_ADMIN", "SUPPORT_LEAD", "SUPPORT_AGENT", "SUPPORT_VIEWER"];

const email = String(process.env.SUPPORT_ADMIN_EMAIL || "").trim().toLowerCase();
const password = String(process.env.SUPPORT_ADMIN_PASSWORD || "");
const name = String(process.env.SUPPORT_ADMIN_NAME || "Cikka Support Lead").trim();
const role = String(process.env.SUPPORT_ADMIN_ROLE || "SUPER_ADMIN").trim().toUpperCase();

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL must be set.");
if (!email || !email.includes("@")) throw new Error("SUPPORT_ADMIN_EMAIL must be a valid email.");
if (password.length < 10) throw new Error("SUPPORT_ADMIN_PASSWORD must be at least 10 characters.");
if (!ROLES.includes(role)) throw new Error(`SUPPORT_ADMIN_ROLE must be one of ${ROLES.join(", ")}.`);

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

async function main() {
  const passwordHash = await bcrypt.hash(password, 10);
  const admin = await prisma.adminUser.upsert({
    where: { email },
    create: { email, name, passwordHash, role, isActive: true },
    update: { passwordHash, role, isActive: true },
  });
  console.log(`Support admin ready: ${admin.email} (${admin.role})`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
