/**
 * Idempotent money movement against Razorpay (flag 66).
 *
 * Every refund / Route transfer reversal is first CLAIMED in the DB under a unique `reversalKey`
 * (RefundClaim). The claim carries a short lease so concurrent attempts serialise (the loser gets
 * RefundInProgressError and must retry later). The holder then:
 *   1. looks for an existing provider object tagged notes.reversalKey (crash between provider call and DB write),
 *   2. otherwise calls the provider with notes.reversalKey,
 *   3. persists the provider id immediately (status DONE).
 * A DONE claim is returned as-is forever: re-running a reversal can never pay twice.
 * Per-order caps make multi-seller payments (shared payment_id) safe: an order can't be refunded
 * beyond what it paid, and the payment's own refundable remainder is checked too.
 */
import { prisma } from "../config/prisma";
import { razorpayService } from "./razorpay.service";
import { razorpayRouteService } from "./razorpayRoute.service";

const LEASE_MS = 60_000;

export class RefundInProgressError extends Error {
  code = "REFUND_IN_PROGRESS" as const;
  constructor(key: string) {
    super(`Refund ${key} is already being processed; retry shortly.`);
  }
}
export class RefundExceedsPaidError extends Error {
  code = "REFUND_EXCEEDS_PAID" as const;
}

export interface ClaimedMoveResult {
  success: boolean;
  providerId?: string;
  amountPaise: number;
  /** True when an earlier attempt had already moved the money. */
  reused: boolean;
  error?: string;
}

type Kind = "REFUND" | "TRANSFER_REVERSAL";

/** Sum of other non-failed claims of an order (what has already been / is being moved). */
export async function claimedPaiseForOrder(orderId: string, kind: Kind, exceptKey?: string, db: any = prisma): Promise<number> {
  const rows = await db.refundClaim.findMany({ where: { orderId, kind }, select: { reversalKey: true, amountPaise: true } });
  return rows.filter((r: any) => r.reversalKey !== exceptKey).reduce((s: number, r: any) => s + Number(r.amountPaise || 0), 0);
}

async function claimOrLoad(p: {
  kind: Kind; targetId: string; reversalKey: string; amountPaise: number; orderId?: string; orderCapPaise?: number;
}) {
  const existing = await prisma.refundClaim.findUnique({ where: { reversalKey: p.reversalKey } });
  if (existing) return { row: existing, created: false };
  try {
    const row = await prisma.$transaction(async (tx: any) => {
      if (p.orderId && typeof tx.$queryRaw === "function") {
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${p.orderId} FOR UPDATE`;
      }
      if (p.orderId && p.orderCapPaise !== undefined) {
        const others = await claimedPaiseForOrder(p.orderId, p.kind, p.reversalKey, tx);
        if (others + p.amountPaise > p.orderCapPaise) {
          throw new RefundExceedsPaidError(
            `${p.kind} of ${p.amountPaise} paise would exceed what order ${p.orderId} paid (${others} already of ${p.orderCapPaise}).`
          );
        }
      }
      return tx.refundClaim.create({
        data: {
          reversalKey: p.reversalKey, kind: p.kind, targetId: p.targetId, orderId: p.orderId ?? null,
          amountPaise: p.amountPaise, status: "CLAIMED", leaseUntil: new Date(Date.now() + LEASE_MS), attempts: 1,
        },
      });
    });
    return { row, created: true };
  } catch (err: any) {
    if (err?.code === "P2002") {
      const row = await prisma.refundClaim.findUnique({ where: { reversalKey: p.reversalKey } });
      if (row) return { row, created: false };
    }
    throw err;
  }
}

async function runClaimed(
  p: { kind: Kind; targetId: string; reversalKey: string; amountPaise: number; orderId?: string; orderCapPaise?: number },
  provider: { find: () => Promise<{ id: string; amountPaise: number } | null>; call: () => Promise<{ success: boolean; id?: string; error?: string }> }
): Promise<ClaimedMoveResult> {
  const { row: row0, created } = await claimOrLoad(p);
  const row: any = row0;
  if (row.status === "DONE") return { success: true, providerId: row.providerId ?? undefined, amountPaise: row.amountPaise, reused: true };

  // Created just now by this call => we hold the lease; otherwise acquire it atomically.
  if (!created) {
    const won = await prisma.refundClaim.updateMany({
      where: { reversalKey: p.reversalKey, status: "CLAIMED", OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }] },
      data: { leaseUntil: new Date(Date.now() + LEASE_MS), attempts: { increment: 1 } },
    });
    if (won.count === 0) {
      const again: any = await prisma.refundClaim.findUnique({ where: { reversalKey: p.reversalKey } });
      if (again?.status === "DONE") return { success: true, providerId: again.providerId ?? undefined, amountPaise: again.amountPaise, reused: true };
      throw new RefundInProgressError(p.reversalKey);
    }
  }

  const finish = async (id: string, amountPaise: number, reused: boolean): Promise<ClaimedMoveResult> => {
    for (let i = 0; ; i++) {
      try {
        await prisma.refundClaim.updateMany({ where: { reversalKey: p.reversalKey }, data: { status: "DONE", providerId: id, leaseUntil: null, lastError: null } });
        break;
      } catch (e: any) {
        if (i >= 2) {
          console.error(`[Refund][ALERT] ${p.reversalKey}: provider id ${id} could not be persisted (${e.message}). Lookup by notes.reversalKey will heal a retry.`);
          break;
        }
      }
    }
    return { success: true, providerId: id, amountPaise, reused };
  };

  const prior = await provider.find();
  if (prior) return finish(prior.id, prior.amountPaise, true);

  const out = await provider.call();
  if (!out.success || !out.id) {
    await prisma.refundClaim.updateMany({ where: { reversalKey: p.reversalKey }, data: { lastError: String(out.error || "provider error").slice(0, 500), leaseUntil: null } });
    return { success: false, amountPaise: p.amountPaise, reused: false, error: out.error || "provider error" };
  }
  return finish(out.id, p.amountPaise, false);
}

/** Refund `amountPaise` of a payment exactly once per `reversalKey`. */
export async function issueRefundOnce(p: {
  paymentId: string; amountPaise: number; reversalKey: string; orderId?: string; orderCapPaise?: number;
  notes?: Record<string, string>; reason?: string;
}): Promise<ClaimedMoveResult> {
  if (!Number.isInteger(p.amountPaise) || p.amountPaise <= 0) throw new Error("Refund amount must be a positive integer (paise)");
  return runClaimed(
    { kind: "REFUND", targetId: p.paymentId, reversalKey: p.reversalKey, amountPaise: p.amountPaise, orderId: p.orderId, orderCapPaise: p.orderCapPaise },
    {
      find: async () => {
        const hit = await razorpayService.findRefundByReversalKey(p.paymentId, p.reversalKey);
        return hit ? { id: hit.refundId, amountPaise: hit.amountPaise } : null;
      },
      call: async () => {
        const remainder = await razorpayService.fetchRefundableRemainder(p.paymentId);
        if (remainder !== null && p.amountPaise > remainder) {
          throw new RefundExceedsPaidError(`Payment ${p.paymentId} has only ${remainder} paise left to refund (asked ${p.amountPaise}).`);
        }
        const r = await razorpayService.refundPayment(p.paymentId, p.amountPaise, { ...(p.notes || {}), reversalKey: p.reversalKey, ...(p.reason ? { reason: p.reason } : {}) });
        return { success: r.success, id: r.refundId, error: r.error };
      },
    }
  );
}

/** Reverse (part of) a seller's Route transfer exactly once per `reversalKey`. amountPaise undefined = reverse all (claim stores `totalPaise`). */
export async function reverseTransferOnce(p: {
  transferId: string; amountPaise: number; reverseAll?: boolean; reversalKey: string; orderId?: string; orderCapPaise?: number; reason?: string;
}): Promise<ClaimedMoveResult> {
  return runClaimed(
    { kind: "TRANSFER_REVERSAL", targetId: p.transferId, reversalKey: p.reversalKey, amountPaise: p.amountPaise, orderId: p.orderId, orderCapPaise: p.orderCapPaise },
    {
      find: async () => {
        const hit = await razorpayRouteService.findReversalByKey(p.transferId, p.reversalKey);
        return hit ? { id: hit.reversalId, amountPaise: hit.amountPaise } : null;
      },
      call: async () => {
        const r = await razorpayRouteService.reverseTransfer(p.transferId, p.reverseAll ? undefined : p.amountPaise, p.reason, { reversalKey: p.reversalKey });
        return { success: r.success, id: r.reversalId, error: r.error };
      },
    }
  );
}
