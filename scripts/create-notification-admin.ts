import "dotenv/config";
import bcrypt from "bcryptjs";
import { PrismaClient } from "../src/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";

/**
 * Create (or reset the password of) a Notification dashboard admin.
 *
 * Usage:
 *   NOTIFICATION_ADMIN_EMAIL=sujal@cikka.club \
 *   NOTIFICATION_ADMIN_PASSWORD='<strong password>' \
 *   NOTIFICATION_ADMIN_NAME='Cikka Notification Admin' \
 *   NOTIFICATION_ADMIN_ROLE=SUPER_ADMIN \
 *   npm run create-notification-admin
 *
 * Roles: NOTIFICATION_ADMIN (default, notification dashboard only) | SUPER_ADMIN
 */
const ROLES = ["SUPER_ADMIN", "NOTIFICATION_ADMIN"];

const email = String(process.env.NOTIFICATION_ADMIN_EMAIL || "").trim().toLowerCase();
const password = String(process.env.NOTIFICATION_ADMIN_PASSWORD || "");
const name = String(process.env.NOTIFICATION_ADMIN_NAME || "Cikka Notification Admin").trim();
const role = String(process.env.NOTIFICATION_ADMIN_ROLE || "NOTIFICATION_ADMIN").trim().toUpperCase();

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL must be set.");
if (!email || !email.includes("@")) throw new Error("NOTIFICATION_ADMIN_EMAIL must be a valid email.");
if (password.length < 10) throw new Error("NOTIFICATION_ADMIN_PASSWORD must be at least 10 characters.");
if (!ROLES.includes(role)) throw new Error(`NOTIFICATION_ADMIN_ROLE must be one of ${ROLES.join(", ")}.`);

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

async function main() {
  const passwordHash = await bcrypt.hash(password, 10);
  const admin = await prisma.adminUser.upsert({
    where: { email },
    create: { email, name, passwordHash, role, isActive: true },
    update: { passwordHash, role, isActive: true },
  });
  console.log(`Notification admin ready: ${admin.email} (${admin.role})`);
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
