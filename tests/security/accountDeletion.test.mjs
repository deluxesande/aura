import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const modules = {
    "@clerk/nextjs/server": `
        export const getAuth = () => ({ userId: globalThis.securityTest.callerId });
        export const clerkClient = async () => ({ users: { deleteUser: async () => {
            globalThis.securityTest.clerkDeletes++;
        } } });
    `,
    "@/utils/lib/prisma": `
        export const masterPrisma = new Proxy({}, {
            get: (_, key) => globalThis.securityTest.masterPrisma[key],
        });
        export const getTenantPrisma = async () => {
            globalThis.securityTest.tenantLookups++;
            throw new Error("Stop before mutations");
        };
    `,
    next: "export {};",
};

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier in modules) {
            return {
                url: `data:text/javascript,${encodeURIComponent(modules[specifier])}`,
                shortCircuit: true,
            };
        }
        return nextResolve(specifier, context);
    },
});

globalThis.securityTest = {};
const { default: handler } = await import("../../pages/api/auth/delete/[userId].ts");

function setup(callerId, target, caller) {
    const state = globalThis.securityTest;
    state.callerId = callerId;
    state.clerkDeletes = 0;
    state.tenantLookups = 0;
    state.masterPrisma = {
        user: {
            findUnique: async ({ where }) => where.clerkId === "target" ? target : caller,
        },
    };
    const response = {
        status(code) { this.code = code; return this; },
        json(body) { this.body = body; return this; },
    };
    return { state, response };
}

test("anonymous deletion is rejected before a database lookup", async () => {
    const { state, response } = setup(null, null, null);
    state.masterPrisma.user.findUnique = () => { throw new Error("Database reached"); };
    await handler({ method: "DELETE", query: { userId: "target" } }, response);
    assert.equal(response.code, 401);
    assert.equal(state.clerkDeletes, 0);
});

test("another user's missing account cannot be deleted from Clerk", async () => {
    const { state, response } = setup("caller", null, null);
    await handler({ method: "DELETE", query: { userId: "target" } }, response);
    assert.equal(response.code, 404);
    assert.equal(state.clerkDeletes, 0);
});

for (const [name, caller] of [
    ["other tenant admin", { businessId: "other", role: "admin", status: "active" }],
    ["same tenant staff", { businessId: "business", role: "user", status: "active" }],
    ["inactive admin", { businessId: "business", role: "admin", status: "inactive" }],
]) {
    test(`${name} cannot delete staff`, async () => {
        const { state, response } = setup("caller", {
            businessId: "business", role: "user",
        }, caller);
        await handler({ method: "DELETE", query: { userId: "target" } }, response);
        assert.equal(response.code, 404);
        assert.equal(state.tenantLookups, 0);
        assert.equal(state.clerkDeletes, 0);
    });
}

test("a member cannot delete another admin", async () => {
    const { state, response } = setup("caller", {
        businessId: "business", role: "admin",
    }, { businessId: "business", role: "admin", status: "active" });
    await handler({ method: "DELETE", query: { userId: "target" } }, response);
    assert.equal(response.code, 404);
    assert.equal(state.tenantLookups, 0);
});

test("an active admin may reach their own staff deletion path", async () => {
    const { state, response } = setup("caller", {
        businessId: "business", role: "user",
    }, { businessId: "business", role: "admin", status: "active" });
    const originalError = console.error;
    console.error = () => {};
    try {
        await handler({ method: "DELETE", query: { userId: "target" } }, response);
    } finally {
        console.error = originalError;
    }
    assert.equal(state.tenantLookups, 1);
    assert.equal(state.clerkDeletes, 0);
});
