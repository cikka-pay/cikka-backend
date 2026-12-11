/// <reference path="../types/express.d.ts" />
import { Request } from "express";
import { prisma } from "../config/prisma";
import { clientIp } from "./portalAuth";

/** Append-only audit entry. Never throws (an audit failure must not break the action's response). */
export async function audit(
  req: Request | null,
  action: string,
  opts: { targetType?: string; targetId?: string; detail?: string; actorId?: string; actorEmail?: string } = {},
  client: any = prisma
) {
  try {
    await client.kycAuditLog.create({
      data: {
        actorId: opts.actorId ?? req?.kycUser?.id ?? null,
        actorEmail: opts.actorEmail ?? req?.kycUser?.email ?? null,
        action,
        targetType: opts.targetType ?? null,
        targetId: opts.targetId ?? null,
        ip: req ? clientIp(req) : null,
        detail: opts.detail ? opts.detail.slice(0, 1000) : null,
      },
    });
  } catch (err: any) {
    console.error(`[KYC audit] failed to write ${action}: ${err?.message}`);
  }
}
