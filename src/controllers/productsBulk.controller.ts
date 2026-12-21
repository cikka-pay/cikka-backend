import { Request, Response } from "express";
import { prisma } from "../config/prisma";
import { asyncHandler } from "../utils/asyncHandler";
import {
  BulkImportError, BULK_MAX_BYTES, TEMPLATE_CSV, commitRows, publicRow, validateBulk,
} from "../services/productBulkImport.service";
import { scheduleImageRehost } from "../services/imageRehost.service";

/** Same gate as createProduct/updateProduct: verified, non-suspended seller only. */
async function loadSellerContext(req: Request, res: Response) {
  const sellerId = req.seller?.id;
  if (!sellerId) { res.status(401).json({ error: "Seller authentication required" }); return null; }
  const seller = await prisma.seller.findUnique({ where: { id: sellerId }, include: { onboarding: true } });
  if (!seller) { res.status(404).json({ error: "Seller not found" }); return null; }
  if (seller.isSuspended) { res.status(403).json({ error: "Your seller account is suspended. You can't add or update products." }); return null; }
  if (seller.onboardingStatus !== "VERIFIED") { res.status(403).json({ error: "Complete KYB verification before adding products." }); return null; }
  return { sellerId, brandName: seller.businessName || seller.onboarding?.businessName || null };
}

function readCsv(req: Request): string {
  const csv = req.body?.csv;
  if (typeof csv !== "string" || !csv.trim()) throw new BulkImportError(400, "Send the file contents as { csv: string }");
  if (Buffer.byteLength(csv, "utf8") > BULK_MAX_BYTES) throw new BulkImportError(413, "File is larger than 2 MB");
  return csv;
}

function sendError(res: Response, e: unknown) {
  if (e instanceof BulkImportError) { res.status(e.status).json({ error: e.message }); return true; }
  return false;
}

export const bulkTemplate = (_req: Request, res: Response) => {
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="cikka-product-import-template.csv"');
  res.send("\uFEFF" + TEMPLATE_CSV);
};

export const bulkValidate = asyncHandler(async (req: Request, res: Response) => {
  const ctx = await loadSellerContext(req, res);
  if (!ctx) return;
  try {
    const v = await validateBulk(prisma as any, ctx, readCsv(req));
    res.json({
      format: v.format, totalRows: v.totalRows, validRows: v.validRows, errorRows: v.errorRows,
      createCount: v.createCount, updateCount: v.updateCount, rows: v.rows.map(publicRow),
    });
  } catch (e) { if (!sendError(res, e)) throw e; }
});

export const bulkCommit = asyncHandler(async (req: Request, res: Response) => {
  const ctx = await loadSellerContext(req, res);
  if (!ctx) return;
  const skipInvalid = req.body?.skipInvalid !== false;
  try {
    // Never trust the client's earlier validation: re-validate from the CSV itself.
    const v = await validateBulk(prisma as any, ctx, readCsv(req));
    if (v.errorRows > 0 && !skipInvalid) {
      res.status(400).json({ error: `${v.errorRows} row(s) have errors. Fix them or import valid rows only.`, errorRows: v.errorRows, rows: v.rows.map(publicRow) });
      return;
    }
    const summary = await commitRows(prisma as any, ctx.sellerId, v.rows);
    // Photos are copied into Cikka storage in the background (fast response; the safety-net cron retries).
    scheduleImageRehost(summary.rows.filter((r) => r.id && (r.result === "created" || r.result === "updated")).map((r) => r.id!));
    res.json({ format: v.format, totalRows: v.totalRows, ...summary });
  } catch (e) { if (!sendError(res, e)) throw e; }
});
