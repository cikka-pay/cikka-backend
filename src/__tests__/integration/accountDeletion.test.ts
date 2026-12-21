import request from "supertest";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import app from "../../app";
import { prisma } from "../../config/prisma";
import { otpService } from "../../external";
import { dbAvailable } from "../dbAvailable";
import { purgeDueAccounts } from "../../services/accountDeletion.service";
import { signUserToken } from "../../utils/jwt";

const PHONE = "+919876500123";

describe.skipIf(!dbAvailable)("Account deletion flow", () => {
  let userId = "";
  let lastOtp = "";

  beforeAll(async () => {
    vi.spyOn(otpService, "sendSms").mockImplementation(async (_p, code) => { lastOtp = code; });
    await prisma.user.deleteMany({ where: { phone: { in: [PHONE, `deleted_x`] } } });
    const u = await prisma.user.create({
      data: { phone: PHONE, phoneVerified: true, name: "Del Test", email: "del.test@example.com" },
    });
    userId = u.id;
    await prisma.userAddress.create({ data: { userId, name: "Del", phone: PHONE, city: "Pune", pincode: "411001" } });
    await prisma.userWallet.create({ data: { userId, ciPoints: 600, mainCiPoints: 0 } });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await prisma.user.deleteMany({ where: { id: userId } }).catch(() => {});
  });

  it("rejects a wrong OTP and the login bypass code", async () => {
    await request(app).post("/api/account-deletion/send-otp").send({ phone: PHONE }).expect(200);
    const bad = lastOtp === "111111" ? "222222" : "111111";
    await request(app).post("/api/account-deletion/verify-otp").send({ phone: PHONE, otp: bad }).expect(400);
  });

  it("does not reveal whether a number is registered", async () => {
    lastOtp = "";
    const res = await request(app).post("/api/account-deletion/send-otp").send({ phone: "+919000000077" }).expect(200);
    expect(res.body.success).toBe(true);
    expect(lastOtp).toBe("");
  });

  it("requires DELETE confirmation, then schedules 14 days and locks the account", async () => {
    await request(app).post("/api/account-deletion/send-otp").send({ phone: PHONE }).expect(200);
    const v = await request(app).post("/api/account-deletion/verify-otp").send({ phone: PHONE, otp: lastOtp }).expect(200);
    const token = v.body.token as string;
    expect(v.body.data.ciPoints).toBe(600);
    expect(v.body.data.addresses).toBe(1);

    await request(app).post("/api/account-deletion/confirm").set("Authorization", `Bearer ${token}`).send({ confirmText: "nope" }).expect(400);
    const c = await request(app).post("/api/account-deletion/confirm").set("Authorization", `Bearer ${token}`).send({ confirmText: "DELETE" }).expect(200);
    const days = (new Date(c.body.pending.scheduledFor).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(13.9);
    expect(days).toBeLessThanOrEqual(14);

    // Existing login sessions are cut off while locked
    await request(app).get("/api/user-auth/me").set("Authorization", `Bearer ${signUserToken(userId)}`).expect(401);

    // Cancel restores access
    await request(app).post("/api/account-deletion/cancel").set("Authorization", `Bearer ${token}`).expect(200);
    await request(app).get("/api/user-auth/me").set("Authorization", `Bearer ${signUserToken(userId)}`).expect(200);
  });

  it("purges after the grace period: anonymises, forfeits points, keeps the row; waits for in-flight orders", async () => {
    await prisma.user.update({ where: { id: userId }, data: { deletionRequestedAt: new Date(), deletionScheduledFor: new Date(Date.now() - 1000) } });
    const seller = await prisma.seller.findFirst();
    let orderId: string | null = null;
    if (seller) {
      const o = await prisma.order.create({
        data: { sellerId: seller.id, userId, orderNumber: `DEL-${Date.now()}`, customerName: "Del", totalAmount: 100, status: "SHIPPED" },
      });
      orderId = o.id;
      const r1 = await purgeDueAccounts();
      expect(r1.postponed).toBeGreaterThanOrEqual(1);
      expect((await prisma.user.findUnique({ where: { id: userId } }))?.deletedAt).toBeNull();
      await prisma.order.update({ where: { id: orderId }, data: { status: "DELIVERED" } });
    }
    const r2 = await purgeDueAccounts();
    expect(r2.purged).toBeGreaterThanOrEqual(1);

    const u = await prisma.user.findUnique({ where: { id: userId }, include: { wallet: true } });
    expect(u?.deletedAt).not.toBeNull();
    expect(u?.phone).toBe(`deleted_${userId}`);
    expect(u?.name).toBeNull();
    expect(u?.email).toBeNull();
    expect(u?.wallet?.ciPoints).toBe(0);
    expect(await prisma.userAddress.count({ where: { userId } })).toBe(0);
    expect(await prisma.loyaltyLedger.count({ where: { userId, idempotencyKey: { startsWith: "ACCOUNT_DELETION:" } } })).toBeGreaterThan(0);
    if (orderId) await prisma.order.delete({ where: { id: orderId } }).catch(() => {});
  });

  it("frees the phone number for a fresh signup after purge", async () => {
    const again = await prisma.user.create({ data: { phone: PHONE, phoneVerified: true } });
    expect(again.id).not.toBe(userId);
    await prisma.user.delete({ where: { id: again.id } });
  });
});
