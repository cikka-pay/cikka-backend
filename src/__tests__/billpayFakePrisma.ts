/**
 * Minimal in-memory stand-in for the Prisma models the BillPay webhook/history code uses.
 * Supports equality `where` clauses (incl. null), { not, in, lt, lte, gt, gte }, OR, and `orderBy: { createdAt }`.
 */

type Row = Record<string, any>;

const num = (x: any) => (x instanceof Date ? x.getTime() : x != null && typeof x === "object" && "toNumber" in x ? x.toNumber() : Number(x));

function matchValue(actual: any, cond: any): boolean {
  if (cond === null) return actual == null;
  if (cond instanceof Date) return actual instanceof Date && actual.getTime() === cond.getTime();
  if (cond && typeof cond === "object" && !Array.isArray(cond)) {
    return Object.entries(cond).every(([op, v]) => {
      switch (op) {
        case "not": return v === null ? actual != null : !matchValue(actual, v);
        case "in": return (v as any[]).includes(actual);
        case "lt": return actual != null && num(actual) < num(v);
        case "lte": return actual != null && num(actual) <= num(v);
        case "gt": return actual != null && num(actual) > num(v);
        case "gte": return actual != null && num(actual) >= num(v);
        case "equals": return matchValue(actual, v);
        default: throw new Error("fake prisma: unsupported operator " + op);
      }
    });
  }
  return actual === cond;
}

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === "OR") return (v as Row[]).some((w) => matches(row, w));
    if (k === "AND") return (v as Row[]).every((w) => matches(row, w));
    return matchValue(row[k], v);
  });
}

function uniqueError(field: string) {
  return Object.assign(new Error(`Unique constraint failed on ${field}`), { code: "P2002" });
}

let seq = 0;
function nextId(prefix: string) {
  seq += 1;
  return `${prefix}-${seq}`;
}
let clock = Date.parse("2026-11-01T00:00:00Z");
function now() {
  clock += 1000;
  return new Date(clock);
}

function sortRows(rows: Row[], orderBy?: Row): Row[] {
  if (!orderBy?.createdAt) return rows;
  const dir = orderBy.createdAt === "desc" ? -1 : 1;
  return [...rows].sort((a, b) => (a.createdAt.getTime() - b.createdAt.getTime()) * dir);
}

export function createFakePrisma() {
  const db = {
    events: [] as Row[],
    txns: [] as Row[],
    users: [] as Row[],
    ledger: [] as Row[],
    pending: [] as Row[],
    shortfalls: [] as Row[],
    holds: [] as Row[],
  };

  const prisma: any = {
    async $transaction(fn: (tx: any) => Promise<any>) {
      return fn(prisma);
    },
    rewardHold: {
      async updateMany({ where, data }: { where: Row; data: Row }) {
        const rows = db.holds.filter((h) => h.userId === where.userId && h.status === where.status);
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      },
    },
    pendingBbpsReward: {
      async upsert({ where, create }: { where: Row; create: Row }) {
        let r = db.pending.find((x) => x.bbpsTxnId === where.bbpsTxnId);
        if (!r) { r = { id: nextId("pend"), appliedAt: null, ...create }; db.pending.push(r); }
        return { ...r };
      },
      async findMany({ where }: { where: Row }) {
        return db.pending.filter((x) => matches(x, where)).map((x) => ({ ...x }));
      },
      async update({ where, data }: { where: Row; data: Row }) {
        const r = db.pending.find((x) => x.id === where.id);
        if (r) Object.assign(r, data);
        return { ...r };
      },
    },
    reversalShortfall: {
      async upsert({ where, update, create }: { where: Row; update: Row; create: Row }) {
        const r = db.shortfalls.find((x) => x.refKey === where.refKey);
        if (r) { Object.assign(r, update); return { ...r }; }
        const row = { id: nextId("sf"), pointsShort: 0, cashPaiseShort: 0, ...create };
        db.shortfalls.push(row);
        return { ...row };
      },
    },
    bbpsWebhookEvent: {
      async create({ data }: { data: Row }) {
        if (db.events.some((e) => e.dedupeKey === data.dedupeKey)) throw uniqueError("dedupeKey");
        const row = { id: nextId("evt"), receivedAt: now(), processedAt: null, error: null, ...data };
        db.events.push(row);
        return { ...row };
      },
      async findUnique({ where }: { where: Row }) {
        const r = db.events.find((e) => matches(e, where));
        return r ? { ...r } : null;
      },
      async update({ where, data }: { where: Row; data: Row }) {
        const r = db.events.find((e) => matches(e, where));
        if (!r) throw new Error("event not found");
        Object.assign(r, data);
        return { ...r };
      },
    },
    bbpsTransaction: {
      async findUnique({ where }: { where: Row }) {
        const r = db.txns.find((t) => matches(t, where));
        return r ? { ...r } : null;
      },
      async findFirst({ where, orderBy }: { where: Row; orderBy?: Row }) {
        const r = sortRows(db.txns.filter((t) => matches(t, where)), orderBy)[0];
        return r ? { ...r } : null;
      },
      async findMany({ where, orderBy, take }: { where: Row; orderBy?: Row; take?: number }) {
        return sortRows(db.txns.filter((t) => matches(t, where)), orderBy)
          .slice(0, take ?? Infinity)
          .map((r) => ({ ...r }));
      },
      async create({ data }: { data: Row }) {
        if (data.setuOrderId && db.txns.some((t) => t.setuOrderId === data.setuOrderId)) {
          throw uniqueError("setuOrderId");
        }
        const ts = now();
        const row: Row = {
          id: nextId("txn"),
          setuOrderId: null, bbpsTxnId: null, refId: null, sessionId: null, userId: null,
          mobileNumber: null, billerId: null, billerName: null, category: null,
          billAmount: null, amountPaid: null, status: "PENDING", paidOn: null,
          errorCode: null, errorMessage: null, disputeRefId: null, disputeStatus: null,
          rawPayload: null, createdAt: ts, updatedAt: ts,
          ...data,
        };
        db.txns.push(row);
        return { ...row };
      },
      async count({ where }: { where: Row }) {
        return db.txns.filter((t) => matches(t, where)).length;
      },
      async updateMany({ where, data }: { where: Row; data: Row }) {
        const rows = db.txns.filter((t) => matches(t, where));
        rows.forEach((r) => Object.assign(r, data, { updatedAt: now() }));
        return { count: rows.length };
      },
      async update({ where, data }: { where: Row; data: Row }) {
        const r = db.txns.find((t) => matches(t, where));
        if (!r) throw new Error("txn not found");
        Object.assign(r, data, { updatedAt: now() });
        return { ...r };
      },
    },
    user: {
      async findUnique({ where }: { where: Row }) {
        const r = db.users.find((u) => u.id === where.id);
        return r ? { id: r.id } : null;
      },
    },
    loyaltyLedger: {
      async findUnique({ where }: { where: Row }) {
        const r = db.ledger.find((l) => l.idempotencyKey === where.idempotencyKey);
        return r ? { ...r } : null;
      },
    },
  };

  function reset() {
    db.events.length = 0;
    db.txns.length = 0;
    db.users.length = 0;
    db.ledger.length = 0;
    db.pending.length = 0;
    db.shortfalls.length = 0;
    db.holds.length = 0;
  }

  return { prisma, db, reset };
}

/** Shared instance: vi.mock factories and tests import the same one. */
export const fakePrisma = createFakePrisma();
