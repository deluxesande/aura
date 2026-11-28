import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

globalThis.staffAccess = { updated: false };

const modules = {
    next: "export const NextApiRequest = null; export const NextApiResponse = null;",
    "@clerk/nextjs/server": "export const getAuth = () => ({ userId: 'manager' }); export const clerkClient = async () => ({});",
    "@/utils/lib/prisma": `export const masterPrisma = new Proxy({}, { get: (_, key) => globalThis.staffAccess.master[key] });
        export const getTenantPrisma = async () => globalThis.staffAccess.tenant;`,
    "@/utils/server/audit": "export const logAction = async () => {};",
    "@/utils/lib/syncUser": "export const syncUserToTenant = async () => {};",
};

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier in modules) {
            return { url: `data:text/javascript,${encodeURIComponent(modules[specifier])}`, shortCircuit: true };
        }
        return nextResolve(specifier, context);
    },
});

const { default: staff } = await import("../../pages/api/users/[id]/index.ts");

function response() {
    return { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
}

function setup() {
    globalThis.staffAccess.updated = false;
    globalThis.staffAccess.master = {
        user: {
            findUnique: async () => ({ id: "manager", businessId: "business", role: "manager", status: "active" }),
            findFirst: async () => ({ id: "staff", businessId: "business", role: "user" }),
            update: async () => { globalThis.staffAccess.updated = true; },
        },
    };
    globalThis.staffAccess.tenant = { store: { findFirst: async () => null } };
}

test("manager cannot assign manager role", async () => {
    setup();
    const res = response();
    await staff({ method: "PATCH", query: { id: "staff" }, body: { role: "manager" } }, res);
    assert.equal(res.code, 403);
    assert.equal(globalThis.staffAccess.updated, false);
});

test("staff cannot be assigned a store from another business", async () => {
    setup();
    const res = response();
    await staff({ method: "PATCH", query: { id: "staff" }, body: { storeId: "foreign-store" } }, res);
    assert.equal(res.code, 400);
    assert.equal(globalThis.staffAccess.updated, false);
});
