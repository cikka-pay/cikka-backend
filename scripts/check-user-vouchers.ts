// Read-only: shows why a user's purchased voucher is (not) in My Coupons.
// Usage: npx tsx scripts/check-user-vouchers.ts 7990318345      (never modifies anything; point DATABASE_URL at the DB to inspect)
import { PrismaClient } from "../src/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import "dotenv/config";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

async function main() {
  const last10 = String(process.argv[2] || "").replace(/\D/g, "").slice(-10);
  if (last10.length !== 10) throw new Error("Pass a 10 digit phone");
  const users = await prisma.user.findMany({ where: { phone: { endsWith: last10 } }, select: { id: true, phone: true, createdAt: true } });
  console.log(`users matching ${last10}: ${users.length}`);
  for (const u of users) {
    console.log(`\nUSER ${u.id} phone=${u.phone}`);
    const orders = await prisma.hubbleOrder.findMany({ where: { userId: u.id }, orderBy: { createdAt: "desc" } });
    console.log(`HubbleOrders: ${orders.length}`);
    for (const o of orders) console.log(`  ${o.orderReference}\t${o.status}\tproduct=${o.productId}\t₹${o.denomination}x${o.quantity}\tpts=${o.points}\thubbleId=${o.hubbleOrderId ?? "-"}\t${o.failureReason ?? ""}\t${o.createdAt.toISOString()}`);
    const vs = await prisma.userVoucher.findMany({ where: { userId: u.id }, orderBy: { createdAt: "desc" }, select: { id: true, orderReference: true, brandTitle: true, status: true, denomination: true, createdAt: true } });
    console.log(`UserVouchers: ${vs.length}`);
    for (const v of vs) console.log(`  ${v.id}\t${v.orderReference}\t${v.brandTitle}\t₹${v.denomination}\t${v.status}\t${v.createdAt.toISOString()}`);
  }
  // A voucher saved under another account of the same phone / orderReference
  const orphan = await prisma.userVoucher.findMany({ where: { userId: { notIn: users.map((u) => u.id) }, orderReference: { in: (await prisma.hubbleOrder.findMany({ where: { userId: { in: users.map((u) => u.id) } }, select: { orderReference: true } })).map((o) => o.orderReference) } } }).catch(() => []);
  if (orphan.length) console.log(`\n!! vouchers with matching order refs but a different userId: ${orphan.length}`);
}
main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
