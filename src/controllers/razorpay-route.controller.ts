import { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler";
import { prisma } from "../config/prisma";
import { razorpayRouteService } from "../services/razorpayRoute.service";
import { disburseSettlement } from "../services/settlement.service";

/**
 * POST /api/razorpay-route/webhook
 * Webhook endpoint for Razorpay Route events:
 * - transfer.processed
 * - transfer.failed
 * - transfer.reversed
 * - settlement.processed
 * - account.activated
 */
export const handleRouteWebhook = asyncHandler(async (req: Request, res: Response) => {
  const signature = (req.headers["x-razorpay-signature"] as string) || "";
  const rawBody = (req as any).rawBody as Buffer | undefined;

  // Signature is mandatory: no header, no configured secret, or no raw body => reject.
  if (!process.env.RAZORPAY_WEBHOOK_SECRET) {
    console.error("[Razorpay Route Webhook] RAZORPAY_WEBHOOK_SECRET is not configured; rejecting.");
    res.status(503).json({ success: false, error: "Webhook not configured" });
    return;
  }
  if (!signature || !rawBody || !razorpayRouteService.verifyWebhookSignature(rawBody, signature)) {
    console.warn("[Razorpay Route Webhook] Missing or invalid webhook signature.");
    res.status(401).json({ success: false, error: "Invalid webhook signature" });
    return;
  }

  // Replay / duplicate guard keyed by Razorpay's event id.
  const eventId = (req.headers["x-razorpay-event-id"] as string) || "";
  if (!eventId) {
    res.status(400).json({ success: false, error: "Missing event id" });
    return;
  }
  try {
    await prisma.webhookEvent.create({
      data: { provider: "razorpay", eventId, event: String(req.body?.event || "") },
    });
  } catch (dupErr: any) {
    if (dupErr?.code === "P2002") {
      res.status(200).json({ success: true, duplicate: true });
      return;
    }
    throw dupErr;
  }

  const event = req.body?.event;
  const payload = req.body?.payload || {};
  console.log(`[Razorpay Route Webhook] Event received: ${event}`);

  try {
    switch (event) {
      case "transfer.processed": {
        const transfer = payload.transfer?.entity;
        const transferId = transfer?.id;
        const utr = transfer?.recipient_settlement_id || transfer?.utr;

        if (transferId) {
          await prisma.settlement.updateMany({
            where: {
              razorpayTransferId: transferId,
              transferStatus: { notIn: ["REVERSED", "SETTLED"] },
            },
            data: {
              status: transfer.on_hold ? "PENDING" : "PAID",
              transferStatus: transfer.on_hold ? "ON_HOLD" : "SETTLED",
              utr: utr || undefined,
            } as any,
          });
        }
        break;
      }

      case "settlement.processed": {
        const settlementEntity = payload.settlement?.entity;
        const utr = settlementEntity?.utr || settlementEntity?.bank_reference;
        const accountId = req.body?.account_id;

        console.log(`[Razorpay Route Webhook] Bank Settlement processed for account ${accountId}, UTR: ${utr}`);
        // A bank settlement batch does not say which of the seller's held transfers it covers, so it must never flip
        // every held payout to SETTLED. Each payout is marked by its own transfer.processed event.
        break;
      }

      case "transfer.failed": {
        const transfer = payload.transfer?.entity;
        const transferId = transfer?.id;
        if (transferId) {
          // Only rows that were not already paid/reversed. The row keeps its transfer id and is NOT retried automatically
          // (a blind retry could double-pay): the [ALERT] below is the signal for a manual re-issue from Razorpay.
          const res = await prisma.settlement.updateMany({
            where: { razorpayTransferId: transferId, transferStatus: { notIn: ["REVERSED", "SETTLED"] } },
            data: { transferStatus: "FAILED" } as any,
          });
          console.error(
            `[Razorpay Webhook][ALERT] transfer.failed transfer=${transferId} rows=${res.count} reason=${transfer?.failure_reason || transfer?.error?.description || "unknown"}`
          );
        }
        break;
      }

      case "transfer.reversed": {
        const reversal = payload.reversal?.entity;
        const transferId = reversal?.transfer_id;
        const reversalAmountPaise = Number(reversal?.amount || 0);

        if (transferId) {
          const settlement = await prisma.settlement.findFirst({
            where: { razorpayTransferId: transferId },
            select: { id: true, netPayable: true, ledgerBreakdown: true },
          });
          if (settlement) {
            const fullPaise = Math.round(Number(settlement.netPayable || 0) * 100);
            const isPartial =
              reversalAmountPaise > 0 && fullPaise > 0 && reversalAmountPaise < fullPaise;
            const prevLedger = (settlement.ledgerBreakdown as Record<string, any>) || {};
            if (isPartial) {
              const prevPartial = Number(prevLedger.partialReversedPaise || 0);
              const nextPartial = prevPartial + reversalAmountPaise;
              await prisma.settlement.update({
                where: { id: settlement.id },
                data: {
                  ...(nextPartial >= fullPaise ? { transferStatus: "REVERSED" } : {}),
                  ledgerBreakdown: {
                    ...prevLedger,
                    partialReversedPaise: nextPartial,
                    lastReversalId: reversal?.id || null,
                  },
                } as any,
              });
            } else {
              await prisma.settlement.update({
                where: { id: settlement.id },
                data: {
                  transferStatus: "REVERSED",
                } as any,
              });
            }
          }
        }
        break;
      }

      case "account.activated": {
        const account = payload.account?.entity;
        const accountId = account?.id;
        const email = account?.email;

        if (accountId) {
          await prisma.seller.updateMany({
            where: {
              OR: [{ razorpayAccountId: accountId }, email ? { email } : undefined].filter(Boolean) as any[],
            },
            data: {
              razorpayAccountId: accountId,
              razorpayAccountStatus: "ACTIVATED",
            } as any,
          });
        }
        break;
      }

      case "payment.captured":
      case "order.paid": {
        const payment = payload.payment?.entity;
        const orderEntity = payload.order?.entity;
        const paymentId = payment?.id as string | undefined;
        const rzpOrderId = (payment?.order_id || orderEntity?.id) as string | undefined;
        const notes = (payment?.notes || orderEntity?.notes || {}) as Record<string, any>;

        if (paymentId) {
          const existingSettlement = await prisma.settlement.findFirst({
            where: { razorpayPaymentId: paymentId },
            select: { id: true, orderNumber: true, transferStatus: true },
          });

          if (existingSettlement) {
            console.log(
              `[Razorpay Webhook] ${event} reconciled: payment=${paymentId} order=${existingSettlement.orderNumber || rzpOrderId || "unknown"} transferStatus=${existingSettlement.transferStatus}`
            );
          } else {
            const noteOrderNo = typeof notes?.orderNumber === "string" ? notes.orderNumber : undefined;
            const matchedOrder = noteOrderNo
              ? await prisma.order.findFirst({
                  where: { orderNumber: noteOrderNo },
                  select: { id: true, orderNumber: true, status: true },
                })
              : null;

            if (matchedOrder) {
              console.log(
                `[Razorpay Webhook] ${event} matched existing order=${matchedOrder.orderNumber} payment=${paymentId} rzpOrder=${rzpOrderId || ""}`
              );
            } else {
              console.error(
                `[Razorpay Webhook][RECONCILE_ALERT] ${event} captured payment=${paymentId} rzpOrder=${rzpOrderId || ""} amountPaise=${payment?.amount ?? orderEntity?.amount_paid ?? "?"} has no matching Settlement/Order (client may have crashed before verify).`
              );
            }
          }
        }
        break;
      }

      default:
        console.log(`[Razorpay Route Webhook] Unhandled event: ${event}`);
    }

    res.status(200).json({ success: true, message: "Webhook processed successfully", event });
  } catch (error: any) {
    console.error(`[Razorpay Route Webhook Error] ${error.message}`);
    // Processing failed: forget this event id so Razorpay's retry is processed instead of being dropped
    // as a duplicate (the 500 below makes Razorpay retry).
    await prisma.webhookEvent
      .deleteMany({ where: { provider: "razorpay", eventId } })
      .catch((e: any) => console.error("[Razorpay Route Webhook] could not release event id", eventId, e?.message));
    res.status(500).json({ success: false, error: "Webhook processing failed" });
  }
});

/**
 * POST /api/razorpay-route/disburse/:id
 * Allows manual or automated trigger to disburse/schedule Route transfer or release hold
 */
export const triggerRouteDisburse = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const { forceEarlyRelease, paymentId } = req.body || {};

  try {
    const result = await disburseSettlement(id, { forceEarlyRelease, paymentId });
    if (result.success) {
      res.status(200).json({
        success: true,
        message: "Razorpay Route settlement processed successfully (T+7).",
        data: result,
      });
    } else {
      res.status(400).json({
        success: false,
        error: result.error || "Failed to process settlement via Razorpay Route.",
        data: result,
      });
    }
  } catch (error: any) {
    res.status(500).json({
      success: false,
      error: error.message || "An error occurred during Razorpay Route settlement disbursal.",
    });
  }
});

/**
 * POST /api/razorpay-route/create-account
 * Manually creates or syncs a seller's linked account on Razorpay Route
 */
export const createLinkedAccountHandler = asyncHandler(async (req: Request, res: Response) => {
  // Admin-only route (see razorpay-route.routes.ts); sellerId identifies the target seller.
  const sellerId = req.body?.sellerId;
  if (!sellerId) {
    res.status(400).json({ success: false, error: "Seller ID is required" });
    return;
  }

  const seller = await prisma.seller.findFirst({
    where: {
      OR: [
        { id: sellerId },
        { onboarding: { applicationId: sellerId } },
      ],
    },
    include: { onboarding: true },
  });

  if (!seller) {
    res.status(404).json({ success: false, error: "Seller not found" });
    return;
  }

  const onboarding = seller.onboarding;
  const targetEmail = (seller.email && seller.email.trim())
    || (onboarding?.signatoryEmail && onboarding.signatoryEmail.trim());

  if (!targetEmail) {
    res.status(400).json({ success: false, error: "Seller verified email is required to create a Razorpay Route linked account." });
    return;
  }

  const result = await razorpayRouteService.createLinkedAccount({
    sellerId: seller.id,
    businessName: seller.businessName || onboarding?.businessName || "Merchant Partner",
    businessType: onboarding?.businessType as any,
    email: targetEmail,
    phone: seller.phone,
    signatoryName: onboarding?.signatoryName || undefined,
    panNumber: onboarding?.panNumber || onboarding?.signatoryPersonalPan || undefined,
    gstNumber: onboarding?.gstNumber || undefined,
    bankAccountNumber: onboarding?.bankAccountNumber || undefined,
    bankIfsc: onboarding?.bankIfsc || undefined,
    bankAccountHolder: onboarding?.bankAccountHolder || undefined,
    address: onboarding?.pickupAddress as any,
  });

  if (result.success) {
    res.status(200).json({
      success: true,
      message: "Razorpay Route linked account created successfully",
      accountId: result.accountId,
      status: result.status,
    });
  } else {
    res.status(400).json({
      success: false,
      error: result.error || "Failed to create Razorpay Route linked account",
    });
  }
});

/**
 * POST /api/razorpay-route/process-eligible-holds
 * POST /api/razorpay-route/process-eligible
 * Releases holds on Razorpay Route for all settlements whose T+7 return window has elapsed.
 */
export const processEligibleSettlementsHandler = asyncHandler(async (req: Request, res: Response) => {
  const now = new Date();
  const eligibleSettlements = await prisma.settlement.findMany({
    where: {
      transferStatus: "ON_HOLD",
      holdUntil: { lte: now },
      razorpayTransferId: { not: null },
      // Never release a payout while a return / damage claim on the order is still open.
      // Suspended sellers are not paid out until the suspension is lifted.
      seller: { isSuspended: false },
      OR: [{ orderId: null }, { order: { returns: { none: { status: { in: ["REQUESTED", "APPROVED"] } } } } }],
    },
    include: { seller: true },
  });

  const results: any[] = [];
  for (const s of eligibleSettlements) {
    if (!s.razorpayTransferId) continue;
    try {
      const releaseRes = await razorpayRouteService.releaseTransferHold(s.razorpayTransferId);
      if (releaseRes.success) {
        const updated = await prisma.settlement.update({
          where: { id: s.id },
          data: {
            status: "PAID",
            transferStatus: "SETTLED",
            disbursedAt: new Date(),
          } as any,
        });

        await prisma.notification.create({
          data: {
            sellerId: s.sellerId,
            type: "SETTLEMENT",
            title: `Settlement Paid: ₹${Number(s.netPayable).toFixed(2)}`,
            body: `T+7 return window completed. Funds have been released and settled to your linked bank account.`,
            metadata: {
              settlementId: s.id,
              transferId: s.razorpayTransferId,
              amount: Number(s.netPayable),
            },
          },
        }).catch(() => {});

        results.push({
          settlementId: s.id,
          transferId: s.razorpayTransferId,
          status: "SETTLED",
          netPayable: Number(s.netPayable),
        });
      } else {
        results.push({
          settlementId: s.id,
          transferId: s.razorpayTransferId,
          status: "FAILED",
          error: releaseRes.error,
        });
      }
    } catch (e: any) {
      results.push({
        settlementId: s.id,
        transferId: s.razorpayTransferId,
        status: "ERROR",
        error: e.message,
      });
    }
  }

  res.status(200).json({
    success: true,
    message: `Processed ${eligibleSettlements.length} eligible settlements`,
    disbursedCount: results.filter((r) => r.status === "SETTLED").length,
    results,
  });
});

