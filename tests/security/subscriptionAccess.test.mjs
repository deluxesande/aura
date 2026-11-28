import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

globalThis.subscriptionAccess = {};

const modules = {
    next: "export const NextApiRequest = null; export const NextApiResponse = null;",
    "@clerk/nextjs/server": `export const getAuth = () => ({ userId: 'owner' });
        export const clerkClient = async () => ({ users: {
            banUser: async id => globalThis.subscriptionAccess.banned.push(id),
            unbanUser: async id => globalThis.subscriptionAccess.unbanned.push(id),
        } });`,
    "@/utils/lib/client": `export const prisma = new Proxy({}, {
        get: (_, key) => globalThis.subscriptionAccess.db[key],
    });`,
    "@/utils/lib/prisma": "export const getTenantPrisma = async () => { throw new Error('Tenant reached'); };",
};

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier in modules) {
            return { url: `data:text/javascript,${encodeURIComponent(modules[specifier])}`, shortCircuit: true };
        }
        return nextResolve(specifier, context);
    },
});

const { default: downgrade } = await import("../../pages/api/subscription/downgrade.ts");

function response() {
    return { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
}

test("downgrade endpoint cannot grant a paid plan", async () => {
    let wrote = false;
    globalThis.subscriptionAccess.db = {
        user: { findUnique: async () => ({ id: "owner", businessId: "business", role: "admin", status: "active" }) },
        subscription: { findFirst: async () => ({ plan: "STARTER" }) },
        $transaction: async () => { wrote = true; },
    };
    const res = response();
    await downgrade({ method: "POST", body: { planId: "PREMIUM" } }, res);
    assert.equal(res.code, 400);
    assert.equal(wrote, false);
});

test("downgrade bans removed staff before changing their database status", async () => {
    const events = [];
    globalThis.subscriptionAccess.banned = [];
    globalThis.subscriptionAccess.unbanned = [];
    globalThis.subscriptionAccess.db = {
        user: {
            findUnique: async () => ({ id: "owner", businessId: "business", role: "admin", status: "active" }),
            findMany: async ({ where }) => where.id?.notIn
                ? [{ clerkId: "staff" }]
                : [{ id: "owner", status: "active" }],
        },
        userInvitation: { count: async () => 0 },
        subscription: { findFirst: async () => ({ plan: "STANDARD" }) },
        $transaction: async (run) => run({
            subscription: {
                updateMany: async () => { events.push([...globalThis.subscriptionAccess.banned]); },
                create: async () => {},
            },
            user: { updateMany: async () => {} },
        }),
    };
    const res = response();
    await downgrade({ method: "POST", body: { planId: "STARTER", activeStaffIds: ["owner"] } }, res);
    assert.equal(res.code, 200);
    assert.deepEqual(globalThis.subscriptionAccess.banned, ["staff"]);
    assert.deepEqual(events, [["staff"]]);
});
