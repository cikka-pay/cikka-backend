// Read-only: lists Cikka Pay (savedFor=PAY) saved cards whose cardType is debit/prepaid so the owner can clean them up.
// Usage: npx tsx scripts/list-pay-debit-cards.ts      (never modifies or deletes anything)
import { PrismaClient } from "../src/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import "dotenv/config";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

async function main() {
  const rows = await prisma.userSavedCard.findMany({
    where: { savedFor: "PAY", cardType: { in: ["debit", "prepaid", "DEBIT", "PREPAID"] } },
    orderBy: { createdAt: "desc" },
    select: { id: true, userId: true, bankName: true, cardNetwork: true, cardType: true, last4: true, status: true, createdAt: true },
  });
  console.log(`PAY-scope debit/prepaid cards: ${rows.length}`);
  for (const r of rows) console.log(`${r.id}\tuser=${r.userId}\t${r.bankName}\t${r.cardNetwork}\t${r.cardType}\t****${r.last4}\t${r.status}\t${r.createdAt.toISOString()}`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(async () => { await prisma.$disconnect(); await pool.end(); });
