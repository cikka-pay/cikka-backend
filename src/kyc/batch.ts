/**
 * KYC batches — 4 fixed IST windows per day:
 *   B1 Morning   06:00–11:59
 *   B2 Afternoon 12:00–17:59
 *   B3 Evening   18:00–23:59
 *   B4 Night     00:00–05:59
 * A submission belongs to the batch of its server-side submission time (never the phone clock).
 */
import { prisma } from "../config/prisma";

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

export const BATCH_SLOTS = [
  { slot: 1, label: "Morning", startHour: 6 },
  { slot: 2, label: "Afternoon", startHour: 12 },
  { slot: 3, label: "Evening", startHour: 18 },
  { slot: 4, label: "Night", startHour: 0 },
] as const;

export type BatchSlot = 1 | 2 | 3 | 4;

export interface BatchWindow {
  id: string;
  date: string; // IST calendar date, YYYY-MM-DD
  slot: BatchSlot;
  label: string;
  windowStart: Date;
  windowEnd: Date; // inclusive end (…:59:59.999)
}

const pad = (n: number) => String(n).padStart(2, "0");

/** IST calendar date string for an instant. */
export function istDateOf(at: Date): string {
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  return `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}`;
}

/** UTC instant of IST midnight for a YYYY-MM-DD date. */
function istMidnightUtc(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y, m - 1, d) - IST_OFFSET_MS;
}

export function isValidIstDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [y, m, d] = date.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

export function windowFor(date: string, slot: BatchSlot): BatchWindow {
  const def = BATCH_SLOTS.find((s) => s.slot === slot)!;
  const start = istMidnightUtc(date) + def.startHour * HOUR;
  return {
    id: `${date}-B${slot}`,
    date,
    slot,
    label: def.label,
    windowStart: new Date(start),
    windowEnd: new Date(start + 6 * HOUR - 1),
  };
}

/** Batch window containing the given instant. */
export function batchWindowAt(at: Date = new Date()): BatchWindow {
  const date = istDateOf(at);
  const istHour = new Date(at.getTime() + IST_OFFSET_MS).getUTCHours();
  const slot: BatchSlot = istHour < 6 ? 4 : istHour < 12 ? 1 : istHour < 18 ? 2 : 3;
  return windowFor(date, slot);
}

/** All 4 batch windows of an IST date, in chronological order (Night first). */
export function windowsForDate(date: string): BatchWindow[] {
  return [4, 1, 2, 3].map((s) => windowFor(date, s as BatchSlot));
}

export function parseBatchId(id: string): { date: string; slot: BatchSlot } | null {
  const m = String(id || "").match(/^(\d{4}-\d{2}-\d{2})-B([1-4])$/);
  if (!m || !isValidIstDate(m[1])) return null;
  return { date: m[1], slot: Number(m[2]) as BatchSlot };
}

/** Upsert the KycBatch row for an instant and return its id. */
export async function ensureBatchAt(at: Date = new Date(), client: any = prisma): Promise<string> {
  const w = batchWindowAt(at);
  await client.kycBatch.upsert({
    where: { id: w.id },
    update: {},
    create: { id: w.id, date: w.date, slot: w.slot, windowStart: w.windowStart, windowEnd: w.windowEnd },
  });
  return w.id;
}
