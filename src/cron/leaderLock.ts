import os from "os";
import crypto from "crypto";
import cron from "node-cron";
import { prisma } from "../config/prisma";

/**
 * Cross-instance cron lock.
 *
 * Every instance schedules every cron job, so with 2+ replicas each job would fire once per replica
 * (double payouts, double notifications). installCronLeaderLock() wraps node-cron's `schedule` so
 * that, at each tick, only the instance that wins a row in `cron_locks` actually runs the job.
 * Call it once, BEFORE the init*Cron() functions. Single-instance behaviour is unchanged.
 *
 * The lock is held for LOCK_TTL_MS and is not released on completion, so a replica whose clock is a
 * second late still sees the lock and skips that tick. LOCK_TTL_MS must stay below the shortest cron
 * interval (1 minute).
 */
const LOCK_TTL_MS = 45_000;
const INSTANCE_ID = `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString("hex")}`;

async function tryAcquire(name: string): Promise<boolean> {
  const nowTs = new Date();
  const until = new Date(nowTs.getTime() + LOCK_TTL_MS);
  const rows = await prisma.$queryRaw<{ lockedBy: string }[]>`
    INSERT INTO "cron_locks" ("name", "lockedUntil", "lockedBy", "updatedAt")
    VALUES (${name}, ${until}, ${INSTANCE_ID}, ${nowTs})
    ON CONFLICT ("name") DO UPDATE
      SET "lockedUntil" = EXCLUDED."lockedUntil", "lockedBy" = EXCLUDED."lockedBy", "updatedAt" = ${nowTs}
      WHERE "cron_locks"."lockedUntil" < ${nowTs}
    RETURNING "lockedBy"`;
  return rows.length === 1 && rows[0].lockedBy === INSTANCE_ID;
}

let installed = false;

export function installCronLeaderLock(): void {
  if (installed) return;
  installed = true;
  const original = cron.schedule.bind(cron) as (...a: any[]) => any;
  let index = 0;
  (cron as any).schedule = (expression: string, fn: (...a: any[]) => any, options?: unknown) => {
    // Same code => same registration order on every instance => same stable lock name.
    const name = `cron:${index++}:${expression}`;
    const guarded = async (...args: any[]) => {
      try {
        if (!(await tryAcquire(name))) return;
      } catch (err: any) {
        console.error(`[cron-lock] could not check lock for ${name}; skipping this tick (${err?.message || err})`);
        return;
      }
      return fn(...args);
    };
    return original(expression, guarded, options);
  };
}
