import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

globalThis.invitationTest = {};

const modules = {
    "@clerk/nextjs/server": `export const getAuth = () => ({ userId: "caller" });
        export const clerkClient = async () => { throw new Error("Clerk reached"); };`,
    "@/utils/lib/client": `export const prisma = new Proxy({}, {
        get: (_, key) => globalThis.invitationTest.prisma[key],
    });`,
    "@/utils/lib/prisma": `export const masterPrisma = new Proxy({}, {
            get: (_, key) => globalThis.invitationTest.prisma[key],
        });
        export const getTenantPrisma = async () => { throw new Error("Tenant reached"); };`,
    "@/utils/lib/syncUser": "export const syncUserToTenant = async () => {};",
    "@novu/api": "export class Novu { constructor() {} }",
};

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier in modules) {
            return {
                url: `data:text/javascript,${encodeURIComponent(modules[specifier])}`,
                shortCircuit: true,
            };
        }
        if (specifier.startsWith("@/utils/server/")) {
            return {
                url: pathToFileURL(resolve(specifier.replace("@/", "") + ".ts")).href,
                shortCircuit: true,
            };
        }
        return nextResolve(specifier, context);
    },
});

const { default: invite } = await import("../../pages/api/auth/invite/post.ts");
const { default: update } = await import("../../pages/api/auth/invite/update.ts");
const { default: remove } = await import("../../pages/api/auth/invite/delete.ts");
const { default: accept } = await import("../../pages/api/auth/invite/accept.ts");

function response() {
    return {
        status(code) { this.code = code; return this; },
        json(body) { this.body = body; return this; },
    };
}

test("admin role cannot be created through an invitation", async () => {
    globalThis.invitationTest.prisma = {
        user: { findUnique: () => { throw new Error("Database reached"); } },
    };
    const res = response();
    await invite({ method: "POST", body: {
        email: "person@example.com",
        role: "admin",
        storeId: "b83f59e7-e679-43e5-9afa-b8c30c168ebd",
    } }, res);
    assert.equal(res.code, 400);
});

test("ordinary members cannot delete an invitation", async () => {
    globalThis.invitationTest.prisma = {
        user: { findUnique: async () => ({
            businessId: "business", status: "active", role: "user",
        }) },
        userInvitation: { findUnique: async () => ({
            businessId: "business", role: "user",
        }) },
    };
    const res = response();
    await remove({ method: "DELETE", body: { id: "invitation" } }, res);
    assert.equal(res.code, 403);
});

test("role update scopes existing users to the invitation business", async () => {
    let where;
    globalThis.invitationTest.prisma = {
        user: {
            findUnique: async ({ where: query }) => query.clerkId
                ? { businessId: "business", status: "active", role: "admin" }
                : { id: "other-business-user" },
            updateMany: async (input) => { where = input.where; return { count: 0 }; },
        },
        userInvitation: {
            findUnique: async () => ({
                businessId: "business", email: "person@example.com",
            }),
            update: async () => ({ id: "invitation", businessId: "business" }),
        },
    };
    const res = response();
    await update({ method: "PUT", body: {
        userId: "invitation", role: "manager",
    } }, res);
    assert.equal(res.code, 200);
    assert.deepEqual(where, {
        id: "other-business-user", businessId: "business",
    });
});

test("invitation acceptance requires a user-supplied password", async () => {
    const res = response();
    const originalError = console.error;
    console.error = () => {};
    try {
        await accept({ method: "POST", body: { token: "token" } }, res);
    } finally {
        console.error = originalError;
    }
    assert.equal(res.code, 400);
    assert.equal(res.body.error, "Invalid invitation details");
});

test("old admin invitations cannot create an admin account", async () => {
    globalThis.invitationTest.prisma = {
        userInvitation: { findUnique: async () => ({
            role: "admin", status: "pending", storeId: "store",
            businessId: "business", expiresAt: new Date(Date.now() + 60000),
        }) },
    };
    const res = response();
    await accept({ method: "POST", body: {
        token: "token", password: "a-long-password",
    } }, res);
    assert.equal(res.code, 400);
    assert.equal(res.body.error, "Invalid invitation role");
});
