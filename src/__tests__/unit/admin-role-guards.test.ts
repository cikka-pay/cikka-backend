import { describe, it, expect } from "vitest";
import request from "supertest";
import app from "../../app";
import { signAdminToken } from "../../utils/jwt";

// Role matrix for the admin API. Access-code tokens (ids ending _root) have no admin row, so no DB is needed.
const tok = (role: string, id = "super_admin_root") => signAdminToken({ id, email: "t@cikka.in", role });
const get = (path: string, role?: string) => {
  const r = request(app).get(path);
  return role ? r.set("Authorization", `Bearer ${tok(role)}`) : r;
};

describe("admin role guards", () => {
  it("rejects requests without a token", async () => {
    expect((await get("/api/admin/sellers/approved")).status).toBe(401);
  });

  it("blocks support roles from every back-office route", async () => {
    for (const p of ["/api/admin/sellers/approved", "/api/admin/rewards/config/live", "/api/admin/sellers/x/commission"]) {
      expect((await get(p, "SUPPORT_AGENT")).status).toBe(403);
    }
  });

  it("keeps the seller-admin panel working for the onboarding verifier role", async () => {
    for (const p of ["/api/admin/sellers/x/commission", "/api/admin/sellers/x/agreement"]) {
      const s = (await get(p, "ONBOARDING_VERIFIER")).status;
      expect([401, 403]).not.toContain(s);
    }
  });

  it("blocks the onboarding verifier from rewards config and money routes", async () => {
    expect((await get("/api/admin/rewards/config/live", "ONBOARDING_VERIFIER")).status).toBe(403);
    expect((await get("/api/admin/bbps/ratio", "ONBOARDING_VERIFIER")).status).toBe(403);
  });

  it("lets the super admin reach rewards config", async () => {
    expect([401, 403]).not.toContain((await get("/api/admin/rewards/config/live", "SUPER_ADMIN")).status);
  });

  it("rejects an unknown role on seller-admin routes", async () => {
    expect((await get("/api/admin/sellers/x/commission", "RANDOM_ROLE")).status).toBe(403);
  });
});
