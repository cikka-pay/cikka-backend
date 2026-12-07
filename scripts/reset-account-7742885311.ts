import "dotenv/config";
import { PrismaClient } from "../src/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";

// One-off: wipe user data for 7742885311 (cards, addresses, vouchers, notifications,
// ledger, profile/onboarding fields) and set balance to exactly 1,00,000 CI Points.
const PHONE = "7742885311";
const POINTS = 100000;

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL must be set.");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

async function main() {
  const users = await prisma.user.findMany({
    where: { phone: { contains: PHONE } },
    include: { wallet: true, savedCards: true },
  });
  console.log(`Found ${users.length} user(s):`);
  for (const u of users) {
    console.log(`  ${u.id} ${u.phone} name=${u.name} cards=${u.savedCards.length} walletCI=${u.wallet?.ciPoints}`);
  }

  // Orphan cards saved by phone without a userId
  const orphan = await prisma.userSavedCard.deleteMany({ where: { phone: { contains: PHONE } } });
  console.log(`Deleted ${orphan.count} card(s) matched by phone.`);

  for (const u of users) {
    await prisma.$transaction(async (tx) => {
      const cards = await tx.userSavedCard.deleteMany({ where: { userId: u.id } });
      const addr = await tx.userAddress.deleteMany({ where: { userId: u.id } });
      const vch = await tx.userVoucher.deleteMany({ where: { userId: u.id } });
      const notif = await tx.userNotification.deleteMany({ where: { userId: u.id } });
      const ledger = await tx.loyaltyLedger.deleteMany({ where: { userId: u.id } });
      console.log(`  ${u.id}: deleted cards=${cards.count} addresses=${addr.count} vouchers=${vch.count} notifications=${notif.count} ledger=${ledger.count}`);

      await tx.user.update({
        where: { id: u.id },
        data: {
          name: null,
          email: null,
          panNumber: null,
          panVerified: false,
          profilePic: null,
          cashbackBalance: 0,
          ciPoints: POINTS,
        },
      });

      const walletData = {
        ciPoints: POINTS,
        cashPaise: 0,
        lifetimeEarnedPoints: POINTS,
        lifetimeRedeemedPoints: 0,
        lifetimeEarnedPaise: 0,
        lifetimeRedeemedPaise: 0,
      };
      await tx.userWallet.upsert({
        where: { userId: u.id },
        update: walletData,
        create: { userId: u.id, ...walletData },
      });
    });
  }

  const after = await prisma.user.findMany({
    where: { phone: { contains: PHONE } },
    include: { wallet: true, savedCards: true },
  });
  console.log("Final state:");
  for (const u of after) {
    console.log(`  ${u.id} ${u.phone} name=${u.name} cards=${u.savedCards.length} userCI=${u.ciPoints} walletCI=${u.wallet?.ciPoints}`);
  }
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(async () => { await prisma.$disconnect(); await pool.end(); });
