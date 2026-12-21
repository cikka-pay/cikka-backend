import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import app from "../../app";
import { prisma } from "../../config/prisma";
import { signUserToken } from "../../utils/jwt";
import { walletService } from "../../services/wallet.service";
import { HubbleRestClient } from "../../services/hubble-rest.service";
import { razorpayService } from "../../services/razorpay.service";
import { shipwayService } from "../../services/shipway.service";
import { jobQueue } from "../../jobs";
import { config } from "../../config/env";
import { WalletTxType } from "../../generated/prisma/client";
import * as stockService from "../../services/stock.service";

describe("Reward Store Security Hardening & Vulnerability Remediation", () => {
  const userToken = signUserToken("user-uuid-111");
  const poorUserToken = signUserToken("user-uuid-poor");

  beforeEach(() => {
    vi.restoreAllMocks();

    // Default mock user
    vi.spyOn(prisma.user, "findUnique").mockImplementation(async ({ where }: any) => {
      if (where.id === "user-uuid-111") {
        return {
          id: "user-uuid-111",
          phone: "+919876543210",
          phoneVerified: true,
          name: "Test User",
          email: "test@cikka.app",
          ciPoints: 5000,
          cashbackBalance: 25.0,
        } as any;
      }
      if (where.id === "user-uuid-poor") {
        return {
          id: "user-uuid-poor",
          phone: "+919123456789",
          phoneVerified: true,
          name: "Poor User",
          email: "poor@cikka.app",
          ciPoints: 10,
          cashbackBalance: 0,
        } as any;
      }
      return null;
    });

    vi.spyOn(prisma.user, "findFirst").mockImplementation(async ({ where }: any) => {
      return {
        id: "user-uuid-111",
        phone: "+919876543210",
        phoneVerified: true,
        ciPoints: 5000,
        cashbackBalance: 25.0,
      } as any;
    });
  });

  describe("1. Hubble Voucher Float & Authentication Security", () => {
    // validateHubbleOrder checks the denomination against the live catalogue entry, so serve one.
    beforeEach(() => {
      vi.spyOn(HubbleRestClient, "getBrandById").mockResolvedValue({
        data: {
          id: "PROD-AMAZON-100",
          title: "Amazon Pay",
          category: ["Shopping"],
          amountRestrictions: { denominations: [100, 500], maxVouchersPerOrder: 10 },
        },
      } as any);
    });

    it("rejects unauthenticated POST /api/hubble/orders with 401", async () => {
      const res = await request(app)
        .post("/api/hubble/orders")
        .send({
          productId: "PROD-AMAZON-100",
          denomination: 500,
          quantity: 1,
        });

      expect(res.status).toBe(401);
    });

    it("rejects POST /api/hubble/orders with 400 when user has insufficient CI Points", async () => {
      // Mock walletService to report only 10 points
      vi.spyOn(walletService, "getBalance").mockResolvedValue({
        ciPoints: 10,
        cashPaise: 0,
        cashRupees: 0,
        mainCiPoints: 10,
        mainCashPaise: 0,
        mainCashRupees: 0,
        lifetimeEarnedPoints: 10,
        lifetimeRedeemedPoints: 0,
        lifetimeEarnedPaise: 0,
        lifetimeRedeemedPaise: 0,
        walletId: "w-poor",
      });

      const res = await request(app)
        .post("/api/hubble/orders")
        .set("Authorization", `Bearer ${poorUserToken}`)
        .send({
          productId: "PROD-AMAZON-100",
          denomination: 500,
          quantity: 1,
        });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
      expect(res.body.error).toContain("Insufficient CI Points");
    });

    it("atomically debits CI points and rolls them back if Hubble definitively rejects the order", async () => {
      vi.spyOn(walletService, "getBalance").mockResolvedValue({
        ciPoints: 5000,
        cashPaise: 0,
        cashRupees: 0,
        mainCiPoints: 5000,
        mainCashPaise: 0,
        mainCashRupees: 0,
        lifetimeEarnedPoints: 5000,
        lifetimeRedeemedPoints: 0,
        lifetimeEarnedPaise: 0,
        lifetimeRedeemedPaise: 0,
        walletId: "w-rich",
      });

      const debitSpy = vi.spyOn(walletService, "debitPoints").mockResolvedValue({
        ledgerEntryId: "led-debit-1",
        walletId: "w-rich",
        balanceAfterPoints: 2000,
        balanceAfterPaise: 0,
      });

      const creditSpy = vi.spyOn(walletService, "creditPoints").mockResolvedValue({
        ledgerEntryId: "led-refund-1",
        walletId: "w-rich",
        balanceAfterPoints: 5000,
        balanceAfterPaise: 0,
      });

      // Simulate a definite partner rejection (4xx): safe to refund
      vi.spyOn(HubbleRestClient, "placeOrder").mockRejectedValue(
        new Error("Hubble order API error (400): Partner rejected the order")
      );

      const res = await request(app)
        .post("/api/hubble/orders")
        .set("Authorization", `Bearer ${userToken}`)
        .send({
          productId: "PROD-AMAZON-100",
          denomination: 500,
          quantity: 1,
        });

      expect(res.status).toBe(502);
      expect(res.body.success).toBe(false);
      expect(res.body.error).toContain("Partner rejected the order");

      // Verify debit occurred first (6 CI Points = ₹1 -> 500 * 6 = 3,000 CI Points)
      expect(debitSpy).toHaveBeenCalledWith(
        "user-uuid-111",
        3000,
        WalletTxType.REDEEM_REWARD,
        expect.anything()
      );

      // Verify rollback refund was executed immediately
      expect(creditSpy).toHaveBeenCalledWith(
        "user-uuid-111",
        3000,
        WalletTxType.EARN_ADMIN,
        expect.anything()
      );
    });

    it("holds points (no auto-refund, 202 PENDING_RECONCILE) when the Hubble outcome is unknown", async () => {
      vi.spyOn(walletService, "getBalance").mockResolvedValue({
        ciPoints: 5000,
        cashPaise: 0,
        cashRupees: 0,
        mainCiPoints: 5000,
        mainCashPaise: 0,
        mainCashRupees: 0,
        lifetimeEarnedPoints: 5000,
        lifetimeRedeemedPoints: 0,
        lifetimeEarnedPaise: 0,
        lifetimeRedeemedPaise: 0,
        walletId: "w-rich",
      });
      vi.spyOn(walletService, "debitPoints").mockResolvedValue({
        ledgerEntryId: "led-debit-1",
        walletId: "w-rich",
        balanceAfterPoints: 2000,
        balanceAfterPaise: 0,
      });
      const creditSpy = vi.spyOn(walletService, "creditPoints");
      vi.spyOn(HubbleRestClient, "placeOrder").mockRejectedValue(new Error("Hubble Partner Downstream Timeout"));

      const res = await request(app)
        .post("/api/hubble/orders")
        .set("Authorization", `Bearer ${userToken}`)
        .send({ productId: "PROD-AMAZON-100", denomination: 500, quantity: 1 });

      // The partner may have issued the voucher, so the points are never refunded automatically.
      expect(res.status).toBe(202);
      expect(res.body.pending).toBe(true);
      expect(res.body.status).toBe("PENDING_RECONCILE");
      expect(creditSpy).not.toHaveBeenCalled();
    });

    it("successfully places order and burns points when balance is sufficient", async () => {
      vi.spyOn(walletService, "getBalance").mockResolvedValue({
        ciPoints: 5000,
        cashPaise: 0,
        cashRupees: 0,
        mainCiPoints: 5000,
        mainCashPaise: 0,
        mainCashRupees: 0,
        lifetimeEarnedPoints: 5000,
        lifetimeRedeemedPoints: 0,
        lifetimeEarnedPaise: 0,
        lifetimeRedeemedPaise: 0,
        walletId: "w-rich",
      });

      vi.spyOn(walletService, "debitPoints").mockResolvedValue({
        ledgerEntryId: "led-debit-1",
        walletId: "w-rich",
        balanceAfterPoints: 2000,
        balanceAfterPaise: 0,
      });

      vi.spyOn(HubbleRestClient, "placeOrder").mockResolvedValue({
        id: "hubble-order-123",
        referenceId: "ref-123",
        status: "SUCCESS",
        vouchers: [
          {
            id: "v-1",
            cardType: "CARD_AND_PIN_NO_SECURED",
            cardPin: "1234",
            cardNumber: "AMZ-9999",
            validTill: "2027-12-31",
            amount: 500,
          },
        ],
        failureReason: null,
      });

      const res = await request(app)
        .post("/api/hubble/orders")
        .set("Authorization", `Bearer ${userToken}`)
        .send({
          productId: "PROD-AMAZON-100",
          denomination: 500,
          quantity: 1,
        });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.points_burned).toBe(3000);
      expect(res.body.remaining_points).toBe(2000);
    });
  });

  describe("2. Hubble Partner Coins Integration (No In-Memory 100k, PostgreSQL Integration)", () => {
    it("returns 0 points (not 100,000) for an unknown user ID", async () => {
      vi.spyOn(prisma.user, "findUnique").mockResolvedValue(null);
      vi.spyOn(prisma.user, "findFirst").mockResolvedValue(null);

      const res = await request(app)
        .get("/api/hubble/balance?userId=unknown_hacker_user");

      expect(res.status).toBe(200);
      expect(res.body.status).toBe("SUCCESS");
      expect(res.body.totalCoins).toBe(0);
      expect(res.body.coins).toBe(0);
      expect(res.body.consumptionEligibility.allowed).toBe(false);
    });

    it("returns real PostgreSQL balance for resolved user", async () => {
      vi.spyOn(walletService, "getBalance").mockResolvedValue({
        ciPoints: 3200,
        cashPaise: 0,
        cashRupees: 0,
        mainCiPoints: 3200,
        mainCashPaise: 0,
        mainCashRupees: 0,
        lifetimeEarnedPoints: 3200,
        lifetimeRedeemedPoints: 0,
        lifetimeEarnedPaise: 0,
        lifetimeRedeemedPaise: 0,
        walletId: "w-1",
      });

      const res = await request(app)
        .get("/api/hubble/balance?userId=user-uuid-111");

      expect(res.status).toBe(200);
      expect(res.body.status).toBe("SUCCESS");
      expect(res.body.totalCoins).toBe(3200);
      expect(res.body.consumptionEligibility.allowed).toBe(true);
    });

    it("POST /api/hubble/debit debits real CI points with idempotency", async () => {
      vi.spyOn(prisma.loyaltyLedger, "findUnique").mockResolvedValue(null as any); // not reversed, no earlier debit
      const debitSpy = vi.spyOn(walletService, "debitPoints").mockResolvedValue({
        ledgerEntryId: "led-hubble-1",
        walletId: "w-1",
        balanceAfterPoints: 2200,
        balanceAfterPaise: 0,
      });

      const res = await request(app)
        .post("/api/hubble/debit")
        .send({
          userId: "user-uuid-111",
          coins: 1000,
          referenceId: "hub-ref-9876",
        });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe("SUCCESS");
      expect(res.body.balance).toBe(2200);
      expect(debitSpy).toHaveBeenCalledWith(
        "user-uuid-111",
        1000,
        WalletTxType.REDEEM_REWARD,
        expect.objectContaining({
          idempotencyKey: "HUBBLE_DEBIT:hub-ref-9876",
        })
      );
    });

    it("POST /api/hubble/reverse looks up original debit and refunds points", async () => {
      // 1. Mock finding original debit
      vi.spyOn(prisma.loyaltyLedger, "findUnique").mockImplementation(async ({ where }: any) => {
        if (where.idempotencyKey === "HUBBLE_DEBIT:hub-ref-9876") {
          return {
            id: "led-hubble-1",
            userId: "user-uuid-111",
            pointsDelta: -1000,
            balanceAfterPoints: 2200,
          } as any;
        }
        return null;
      });

      const creditSpy = vi.spyOn(walletService, "creditPoints").mockResolvedValue({
        ledgerEntryId: "led-rev-1",
        walletId: "w-1",
        balanceAfterPoints: 3200,
        balanceAfterPaise: 0,
      });

      const res = await request(app)
        .post("/api/hubble/reverse")
        .send({
          userId: "user-uuid-111",
          referenceId: "hub-ref-9876",
        });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe("SUCCESS");
      expect(res.body.balance).toBe(3200);
      expect(creditSpy).toHaveBeenCalledWith(
        "user-uuid-111",
        1000,
        WalletTxType.EARN_ADMIN,
        expect.objectContaining({
          idempotencyKey: "HUBBLE_REVERSE:hub-ref-9876",
        })
      );
    });
  });

  describe("3. Physical Rewards 3DS OTP Security", () => {
    const body = {
      order_id: "order_rw_12345",
      payment_id: "pay_rw_12345",
      otp: "999999", // arbitrary OTP: it is never enough on its own
      product_name: "Sony WH-1000XM5",
      product_value: 29990,
      points_burned: 29990,
    };

    it("rejects unauthenticated 3DS verification with 401", async () => {
      const res = await request(app).post("/api/rewards/verify-card-otp").send(body);
      expect(res.status).toBe(401);
    });

    it("never fulfils a redemption in production without a Razorpay-confirmed payment", async () => {
      const original = config.isProduction;
      (config as any).isProduction = true;
      const verifySpy = vi.spyOn(razorpayService, "fetchVerifiedPayment").mockResolvedValue(null as any);
      try {
        const res = await request(app)
          .post("/api/rewards/verify-card-otp")
          .set("Authorization", `Bearer ${userToken}`)
          .send(body);

        expect(res.status).toBe(400);
        expect(res.body.success).toBe(false);
        expect(res.body.verified).toBe(false);
        // The client-supplied value/points are ignored: the order cannot be fulfilled either way.
        expect(res.body.points_burned).toBeUndefined();
      } finally {
        (config as any).isProduction = original;
        verifySpy.mockRestore();
      }
    });
  });

  describe("4. Physical Rewards Catalog Price & Points Integrity", () => {
    const catalogProduct = (over: any = {}, sellerOver: any = {}) => ({
      id: "prod-1",
      name: "Reward Product",
      price: 1000 as any,
      status: "ACTIVE" as any,
      stockQty: 10,
      weightGrams: 500,
      sellerId: "seller-1",
      variants: [],
      seller: { isSpecialSeller: false, isSuspended: false, ...sellerOver },
      ...over,
    });
    const mockBalance = (mainCiPoints: number) =>
      vi.spyOn(walletService, "getBalance").mockResolvedValue({
        ciPoints: mainCiPoints,
        cashPaise: 0,
        cashRupees: 0,
        mainCiPoints,
        mainCashPaise: 0,
        mainCashRupees: 0,
        lifetimeEarnedPoints: mainCiPoints,
        lifetimeRedeemedPoints: 0,
        lifetimeEarnedPaise: 0,
        lifetimeRedeemedPaise: 0,
        walletId: "w-test",
      });

    it("ignores client-supplied points and prices the redemption from the catalogue", async () => {
      // Rs 45,000 item from a normal seller: ceil(6 * (1 - 0.22) * 45000) = 210,600 CI Points
      vi.spyOn(prisma.product, "findMany").mockResolvedValue([
        catalogProduct({ id: "prod-apple-watch-10", name: "Apple Watch Series 10", price: 45000 }),
      ] as any);
      mockBalance(5000);

      // Attacker attempts to initiate redemption with 1 point for a 45,000 rupee item
      const res = await request(app)
        .post("/api/rewards/initiate-redemption")
        .set("Authorization", `Bearer ${userToken}`)
        .send({
          productId: "prod-apple-watch-10",
          productName: "Apple Watch Series 10",
          productValue: 45000,
          pointsRequired: 1, // Tampered!
        });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
      expect(res.body.required_ci_points).toBe(210600);
      expect(res.body.required_ci_points).not.toBe(1);
    });

    it("rejects out-of-stock catalog items", async () => {
      vi.spyOn(prisma.product, "findMany").mockResolvedValue([
        catalogProduct({ id: "prod-sold-out", name: "Sold Out Headphones", price: 5000, stockQty: 0 }),
      ] as any);

      const res = await request(app)
        .post("/api/rewards/initiate-redemption")
        .set("Authorization", `Bearer ${userToken}`)
        .send({ productId: "prod-sold-out", productValue: 5000, pointsRequired: 5000 });

      expect(res.status).toBe(409);
      expect(res.body.success).toBe(false);
      expect(res.body.code).toBe("PRODUCT_UNAVAILABLE");
      expect(res.body.error).toContain("out of stock");
    });

    it("computes 6 * (1 - c) * V (4,680 normal / 3,480 special on ₹1,000) from the seller tier", async () => {
      mockBalance(1000);

      // 1. Normal Seller (22% comm) -> requires 4,680 CI Points
      vi.spyOn(prisma.product, "findMany").mockResolvedValue([
        catalogProduct({ id: "prod-norm-1000" }, { isSpecialSeller: false }),
      ] as any);
      const resNorm = await request(app)
        .post("/api/rewards/initiate-redemption")
        .set("Authorization", `Bearer ${userToken}`)
        .send({ productId: "prod-norm-1000", productValue: 1000, pointsRequired: 1000 });

      expect(resNorm.status).toBe(400);
      expect(resNorm.body.required_ci_points).toBe(4680);

      // 2. Special Seller (42% comm) -> requires 3,480 CI Points
      vi.spyOn(prisma.product, "findMany").mockResolvedValue([
        catalogProduct({ id: "prod-spec-1000", sellerId: "sel-spec-rw" }, { isSpecialSeller: true }),
      ] as any);
      const resSpec = await request(app)
        .post("/api/rewards/initiate-redemption")
        .set("Authorization", `Bearer ${userToken}`)
        .send({ productId: "prod-spec-1000", productValue: 1000, pointsRequired: 1000 });

      expect(resSpec.status).toBe(400);
      expect(resSpec.body.required_ci_points).toBe(3480);
    });
  });

  describe("5. User Balance Endpoint Security", () => {
    it("rejects unauthenticated balance inquiry without params with 401", async () => {
      const res = await request(app).get("/api/rewards/balance");

      expect(res.status).toBe(401);
      expect(res.body.error).toBeTruthy();
    });

    it("returns real wallet balance for authenticated user without 100k fallback", async () => {
      vi.spyOn(walletService, "getBalance").mockResolvedValue({
        ciPoints: 750,
        cashPaise: 5000,
        cashRupees: 50.0,
        mainCiPoints: 750,
        mainCashPaise: 5000,
        mainCashRupees: 50.0,
        lifetimeEarnedPoints: 750,
        lifetimeRedeemedPoints: 0,
        lifetimeEarnedPaise: 5000,
        lifetimeRedeemedPaise: 0,
        walletId: "w-750",
      });

      const res = await request(app)
        .get("/api/rewards/balance")
        .set("Authorization", `Bearer ${userToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.ci_points).toBe(750);
      expect(res.body.cashback_balance).toBe(50.0);
    });
  });

  describe("6. Rewards Integrity: Real Zero Balance, Quote Cashback & Mall Rewards", () => {
    // verify-payment now asks Razorpay for the captured amount and checks the cashback reservation.
    // Non-production dev-mock path: no live payment lookup, no reservation row.
    beforeEach(() => {
      vi.spyOn(razorpayService, "fetchVerifiedPayment").mockResolvedValue(null as any);
      vi.spyOn(prisma.mallCashbackReservation, "findUnique").mockResolvedValue(null);
      // Stock / weight lookups used by the checkout guard and the shipping quote.
      vi.spyOn(prisma.product, "findMany").mockImplementation((async ({ where }: any) =>
        (where?.id?.in ?? []).map((id: string) => ({
          id,
          name: id,
          status: "ACTIVE",
          stockQty: 10,
          weightGrams: 500,
          variants: [],
          seller: { isSuspended: false },
        }))) as any);
    });

    it("returns 0 CI Points (no synthetic 10,000 override) for dev bypass ID when DB wallet is absent", async () => {
      vi.spyOn(prisma.userWallet, "findUnique").mockResolvedValue(null);

      const bal = await walletService.getBalance("975ada92-b982-4205-8c49-4f2723fce75a");
      expect(bal.ciPoints).toBe(0);
      expect(bal.cashRupees).toBe(0);
    });

    it("caps /api/mall/quote cashback discount by user's actual wallet cashback balance", async () => {
      vi.spyOn(prisma.product, "findUnique").mockResolvedValue({
        id: "prod-mall-1",
        name: "Leather Bag",
        price: 2500 as any,
        mrp: 3000 as any,
        brandName: "Cikka",
        sellerId: "seller-1",
        variants: [],
      } as any);

      vi.spyOn(walletService, "getBalance").mockResolvedValue({
        ciPoints: 0,
        cashPaise: 2500, // ₹25 real cashback balance
        cashRupees: 25,
        mainCiPoints: 0,
        mainCashPaise: 2500,
        mainCashRupees: 25,
        lifetimeEarnedPoints: 0,
        lifetimeRedeemedPoints: 0,
        lifetimeEarnedPaise: 2500,
        lifetimeRedeemedPaise: 0,
        walletId: "w-cb",
      });

      const res = await request(app)
        .post("/api/mall/quote")
        .set("Authorization", `Bearer ${userToken}`)
        .send({
          items: [{ id: "prod-mall-1", qty: 1 }],
          deliveryOption: "standard",
          useCashback: true,
        });

      expect(res.status).toBe(200);
      expect(res.body.cashback_balance).toBe(25);
      expect(res.body.discounts.cashback).toBe(25);
      expect(res.body.fees.platform_fee).toBe(9.99);
      expect(res.body.fees.platform_fee_gst).toBe(1.8);
      expect(res.body.fees.platform_fee_total).toBe(11.79);
      expect(res.body.total).toBe(2486.79);
    });

    it("rejects /api/mall/quote with 401 AUTH_REQUIRED_FOR_CASHBACK when unauthenticated user requests cashback", async () => {
      vi.spyOn(prisma.product, "findUnique").mockResolvedValue({
        id: "prod-mall-1",
        name: "Leather Bag",
        price: 2500 as any,
        mrp: 3000 as any,
        brandName: "Cikka",
        sellerId: "seller-1",
        variants: [],
      } as any);

      const res = await request(app)
        .post("/api/mall/quote")
        .send({
          items: [{ id: "prod-mall-1", qty: 1 }],
          deliveryOption: "standard",
          useCashback: true,
        });

      expect(res.status).toBe(401);
      expect(res.body.code).toBe("AUTH_REQUIRED_FOR_CASHBACK");
    });

    it("computes accurate Mall rewards for >₹1,000 subtotal without dividing rupees by 100", async () => {
      vi.spyOn(razorpayService, "verifyPaymentSignature").mockReturnValue(true);
      vi.spyOn(shipwayService, "pushOrderData").mockResolvedValue({
        status: "success",
        message: "Mocked for unit test",
        awb_number: "TEST_AWB_2500",
        shipway_order_id: "order_dev_test_2500",
        carrier_name: "DTDC",
      });
      vi.spyOn(prisma.seller, "findMany").mockResolvedValue([
        {
          id: "sel-1",
          businessName: "Cikka Flagship Store",
          isSpecialSeller: false,
          razorpayAccountId: "acc_test_1",
          onboarding: { pickupAddress: { pincode: "122008" } },
          commissionConfig: null,
        } as any,
      ]);
      // Settlement profile lookups: no DB in CI, so never depend on what a developer database holds.
      vi.spyOn(prisma.sellerCommissionConfig, "findUnique").mockResolvedValue(null as any);
      vi.spyOn(prisma.seller, "findUnique").mockResolvedValue({ id: "sel-1", businessName: "Cikka Flagship Store", isSpecialSeller: false } as any);
      vi.spyOn(prisma.sellerOnboarding, "findUnique").mockResolvedValue(null as any);
      vi.spyOn(prisma.sellerAgreementConfig, "findUnique").mockResolvedValue(null as any);
      vi.spyOn(prisma.product, "findFirst").mockResolvedValue({ id: "prod-default-1" } as any);
      vi.spyOn(prisma.product, "findUnique").mockResolvedValue(null);
      vi.spyOn(prisma.order, "findUnique").mockResolvedValueOnce(null as any).mockResolvedValue({ id: "ord-1" } as any); // first lookup: no existing order; later lookups: row exists (partial pipeline mocks)
      vi.spyOn(stockService, "decrementStockForOrder").mockResolvedValue(undefined as any);
      vi.spyOn(prisma.settlement, "create").mockResolvedValue({ id: "set-1" } as any);
      vi.spyOn(prisma.notification, "create").mockResolvedValue({} as any);
      vi.spyOn(prisma.order, "upsert").mockResolvedValue({
        id: "ord-1",
        orderNumber: "order_dev_test_2500",
        items: [],
      } as any);
      const enqueueSpy = vi.spyOn(jobQueue, "enqueue").mockResolvedValue(undefined as any);

      const res = await request(app)
        .post("/api/payment/verify-payment")
        .set("Authorization", `Bearer ${userToken}`)
        .send({
          razorpay_order_id: "order_dev_test_2500",
          razorpay_payment_id: "pay_dev_test_2500",
          razorpay_signature: "mock_signature_valid",
          subtotal: 2500,
          amount: 251179, // dev-mock paid amount in paise (the server never reads subtotal)
          customer_phone: "+919876543210",
          // Real carts always carry item prices; rewards run on the product value (the Rs 11.79 fee excluded).
          items: [{ id: "prod-default-1", name: "Cotton Tee", price: 2500, qty: 1 }],
        });

      expect(res.status).toBe(200);
      expect(res.body.cashback_earned).toBe(21);
      expect(res.body.ci_points_earned).toBe(1275);
      expect(enqueueSpy).toHaveBeenCalledWith(
        "reward.credit",
        expect.objectContaining({
          userId: "user-uuid-111",
          razorpayOrderId: "order_dev_test_2500",
          ciPoints: 1275,
          cashbackRupees: 21,
        }),
        expect.objectContaining({ key: "order_dev_test_2500" })
      );
    });

    it("scales Order totalAmount and Seller Settlement deductions for qty > 1", async () => {
      vi.spyOn(razorpayService, "verifyPaymentSignature").mockReturnValue(true);
      const shipwaySpy = vi.spyOn(shipwayService, "pushOrderData").mockResolvedValue({
        status: "success",
        message: "Mocked for unit test",
        awb_number: "TEST_AWB_QTY2",
        shipway_order_id: "order_qty_2x",
        carrier_name: "DTDC",
      });
      vi.spyOn(prisma.seller, "findMany").mockResolvedValue([
        {
          id: "sel-qty-1",
          businessName: "Cikka Normal Seller",
          isSpecialSeller: false,
          razorpayAccountId: "acc_test_qty",
          onboarding: { pickupAddress: { pincode: "122008" } },
          commissionConfig: null,
        } as any,
      ]);
      vi.spyOn(prisma.sellerCommissionConfig, "findUnique").mockResolvedValue(null);
      vi.spyOn(prisma.seller, "findUnique").mockResolvedValue({
        id: "sel-qty-1",
        businessName: "Cikka Normal Seller",
      } as any);
      vi.spyOn(prisma.sellerOnboarding, "findUnique").mockResolvedValue(null);
      vi.spyOn(prisma.sellerAgreementConfig, "findUnique").mockResolvedValue(null);
      vi.spyOn(prisma.product, "findFirst").mockResolvedValue({ id: "prod-qty-1", stockQty: 10 } as any);
      vi.spyOn(prisma.product, "findUnique").mockResolvedValue({ id: "prod-qty-1", name: "Cotton Tee", category: "Fashion", price: 1000, sellerId: "sel-qty-1", stockQty: 10, seller: { id: "sel-qty-1", businessName: "Cikka Normal Seller", onboarding: { pickupAddress: { pincode: "122008" } }, commissionConfig: null } } as any);
      vi.spyOn(prisma.product, "update").mockResolvedValue({} as any);
      vi.spyOn(prisma.order, "findUnique").mockResolvedValue(null as any); // no existing order (first confirmation)
      vi.spyOn(stockService, "decrementStockForOrder").mockResolvedValue(undefined as any);
      vi.spyOn(prisma.settlement, "create").mockResolvedValue({ id: "set-1" } as any);
      vi.spyOn(prisma.notification, "create").mockResolvedValue({} as any);
      const orderUpsertSpy = vi.spyOn(prisma.order, "upsert").mockResolvedValue({
        id: "ord-qty-1",
        orderNumber: "order_qty_2x",
        items: [],
      } as any);
      const settlementCreateSpy = vi.spyOn(prisma.settlement, "create").mockResolvedValue({
        id: "settle-qty-1",
      } as any);
      vi.spyOn(jobQueue, "enqueue").mockResolvedValue(undefined as any);

      const res = await request(app)
        .post("/api/payment/verify-payment")
        .set("Authorization", `Bearer ${userToken}`)
        .send({
          razorpay_order_id: "order_qty_2x",
          razorpay_payment_id: "pay_qty_2x",
          razorpay_signature: "mock_signature_valid",
          subtotal: 2000,
          amount_in_paise: 201179,
          items: [{ id: "prod-qty-1", name: "Cotton Tee", price: 1000, qty: 2 }],
        });

      expect(res.status).toBe(200);
      // The Shipway push now happens when the seller packs the order, not at payment time.
      expect(shipwaySpy).not.toHaveBeenCalled();
      expect(orderUpsertSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            totalAmount: 2000,
          }),
        })
      );
      expect(settlementCreateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            grossSales: 2000,
            // Seller shipping (flat fallback quote) and the Rs 15 seller platform fee are charged once
            // per seller per cart, not per unit.
            shippingFee: 55,
            sellerPlatformFee: 15,
          }),
        })
      );
      // 8.5% of the Rs 2,000 product value at 6 pts = Rs 1 -> 1,020 CI Points
      expect(res.body.ci_points_earned).toBe(1020);
    });

    it("applies 42% default commission and 25% rewards (1,500 pts on ₹1,000) for Special Sellers and handles mixed carts", async () => {
      vi.spyOn(razorpayService, "verifyPaymentSignature").mockReturnValue(true);
      vi.spyOn(shipwayService, "pushOrderData").mockResolvedValue({
        status: "success",
        message: "Mocked for unit test",
        awb_number: "TEST_AWB_SPEC",
        shipway_order_id: "order_special_1000",
        carrier_name: "DTDC",
      });

      const specialSeller = {
        id: "sel-special-1",
        businessName: "Aeraa Luxury",
        isSpecialSeller: true,
        razorpayAccountId: "acc_spec_1",
        onboarding: { pickupAddress: { pincode: "122008" } },
        commissionConfig: null,
      } as any;
      const normalSeller = {
        id: "sel-normal-1",
        businessName: "Normal Merch",
        isSpecialSeller: false,
        razorpayAccountId: "acc_norm_1",
        onboarding: { pickupAddress: { pincode: "226005" } },
        commissionConfig: null,
      } as any;

      vi.spyOn(prisma.seller, "findUnique").mockImplementation(async ({ where }: any) => {
        if (where.id === "sel-special-1") return specialSeller;
        if (where.id === "sel-normal-1") return normalSeller;
        return null;
      });
      vi.spyOn(prisma.sellerCommissionConfig, "findUnique").mockResolvedValue(null);
      vi.spyOn(prisma.sellerOnboarding, "findUnique").mockResolvedValue(null);
      vi.spyOn(prisma.sellerAgreementConfig, "findUnique").mockResolvedValue(null);
      vi.spyOn(prisma.product, "findFirst").mockResolvedValue({ id: "prod-spec-1", stockQty: 10 } as any);
      vi.spyOn(prisma.product, "findUnique").mockImplementation(async ({ where }: any) => {
        if (where.id === "prod-spec-1") return { id: "prod-spec-1", name: "Luxury Jacket", category: "Fashion", price: 1000, sellerId: specialSeller.id, stockQty: 10, seller: specialSeller } as any;
        if (where.id === "prod-norm-1") return { id: "prod-norm-1", name: "Normal Shirt", category: "Fashion", price: 1000, sellerId: normalSeller.id, stockQty: 10, seller: normalSeller } as any;
        return null;
      });
      vi.spyOn(prisma.product, "update").mockResolvedValue({} as any);
      vi.spyOn(prisma.order, "findUnique").mockResolvedValue(null as any); // no existing order (first confirmation)
      vi.spyOn(stockService, "decrementStockForOrder").mockResolvedValue(undefined as any);
      vi.spyOn(prisma.settlement, "create").mockResolvedValue({ id: "set-1" } as any);
      vi.spyOn(prisma.notification, "create").mockResolvedValue({} as any);
      vi.spyOn(prisma.order, "upsert").mockResolvedValue({
        id: "ord-spec-1",
        orderNumber: "order_special_1000",
        items: [],
      } as any);
      const settlementCreateSpy = vi.spyOn(prisma.settlement, "create").mockResolvedValue({
        id: "settle-spec-1",
      } as any);
      const enqueueSpy = vi.spyOn(jobQueue, "enqueue").mockResolvedValue(undefined as any);

      // 1. Single Special Seller product (₹1,000) -> 42% commission (₹468.56 payout), 1,500 pts (25%)
      const resSpecial = await request(app)
        .post("/api/payment/verify-payment")
        .set("Authorization", `Bearer ${userToken}`)
        .send({
          razorpay_order_id: "order_special_1000",
          razorpay_payment_id: "pay_special_1000",
          razorpay_signature: "mock_signature_valid",
          subtotal: 1000,
          amount_in_paise: 101179,
          items: [{ id: "prod-spec-1", name: "Luxury Jacket", sellerId: "sel-special-1", price: 1000, qty: 1 }],
        });

      expect(resSpecial.status).toBe(200);
      expect(resSpecial.body.is_special_seller).toBe(true);
      expect(resSpecial.body.cashback_earned).toBe(24);
      expect(settlementCreateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            commissionRate: 42,
            commissionAmount: 355.93,
            netPayable: 468.56,
          }),
        })
      );
      expect(resSpecial.body.ci_points_earned).toBe(1500);

      // 2. Mixed cart: ₹1,000 Normal Seller (510 pts) + ₹1,000 Special Seller (1,500 pts) = 2,010 pts
      enqueueSpy.mockClear();
      const resMixed = await request(app)
        .post("/api/payment/verify-payment")
        .set("Authorization", `Bearer ${userToken}`)
        .send({
          razorpay_order_id: "order_mixed_2000",
          razorpay_payment_id: "pay_mixed_2000",
          razorpay_signature: "mock_signature_valid",
          subtotal: 2000,
          amount_in_paise: 201179,
          items: [
            { id: "prod-norm-1", name: "Normal Shirt", sellerId: "sel-normal-1", price: 1000, qty: 1 },
            { id: "prod-spec-1", name: "Luxury Jacket", sellerId: "sel-special-1", price: 1000, qty: 1 },
          ],
        });

      expect(resMixed.status).toBe(200);
      expect(resMixed.body.ci_points_earned).toBe(2010);
      expect(enqueueSpy).toHaveBeenCalledWith(
        "reward.credit",
        expect.objectContaining({
          ciPoints: 2010,
        }),
        expect.anything()
      );
    });
  });
});

