/**
 * Detects once whether a usable Postgres is reachable through the app's own Prisma client.
 * A missing, placeholder, rejected (e.g. SASL/auth), unreachable or un-migrated DATABASE_URL => false,
 * so DB-backed suites report "skipped" locally and still run in CI with a database.
 *
 * Usage: `describe.skipIf(!dbAvailable)("...", () => { ... })`
 */
import "../config/env"; // loads dotenv so DATABASE_URL matches what the app sees
import fs from "node:fs";
import path from "node:path";
import { prisma } from "../config/prisma";

/** True when every local prisma migration has been applied (an out-of-date schema breaks DB suites). */
async function schemaUpToDate(): Promise<boolean> {
  const dir = path.resolve(__dirname, "../../prisma/migrations");
  if (!fs.existsSync(dir)) return true;
  const local = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  const rows = await prisma.$queryRaw<{ migration_name: string }[]>`
    SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL`;
  const applied = new Set(rows.map((r) => r.migration_name));
  return local.every((m) => applied.has(m));
}

async function detect(): Promise<boolean> {
  const url = process.env.DATABASE_URL;
  if (!url || /(\$\{|<[^>]+>|your[-_]|changeme|placeholder|example\.com)/i.test(url)) return false;
  try {
    return await Promise.race([
      schemaUpToDate(),
      new Promise<boolean>((_, rej) => setTimeout(() => rej(new Error("db probe timeout")), 5000)),
    ]);
  } catch {
    return false;
  }
}

export const dbAvailable: boolean = await detect();
