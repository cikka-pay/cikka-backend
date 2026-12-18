import { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler";
import { getLogisticsStats } from "../services/logisticsStats.service";

/** GET /api/admin/logistics/stats?from=YYYY-MM-DD&to=YYYY-MM-DD (defaults: last 30 days). */
export const logisticsStats = asyncHandler(async (req: Request, res: Response) => {
  const to = req.query.to ? new Date(String(req.query.to)) : new Date();
  const from = req.query.from ? new Date(String(req.query.from)) : new Date(to.getTime() - 30 * 86400000);
  if (isNaN(from.getTime()) || isNaN(to.getTime())) {
    res.status(400).json({ success: false, error: "Invalid from/to date" });
    return;
  }
  if (req.query.to && String(req.query.to).length <= 10) to.setUTCHours(23, 59, 59, 999);
  res.json({ success: true, from, to, ...(await getLogisticsStats(from, to)) });
});
