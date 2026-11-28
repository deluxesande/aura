import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

globalThis.kraTest = {};

const modules = {
    "@clerk/nextjs/server": "export const getAuth = () => ({ userId: 'caller' });",
    "@/utils/lib/client": `export const prisma = new Proxy({}, {
        get: (_, key) => globalThis.kraTest.master[key],
    });`,
    "@/utils/lib/prisma": `export const getTenantPrisma = async () => {
        globalThis.kraTest.tenantLookups++;
        return globalThis.kraTest.tenant;
    };`,
    axios: `export default {
        get: async () => ({ data: { access_token: "token" } }),
        post: async (url, body) => {
            globalThis.kraTest.payload = body;
            return { data: { Status: "OK", AckNumber: "ack", PRN: "prn",
                ComputedTax: "3", TaxPayable: "3" } };
        },
    };`,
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

const { default: fileTot } = await import("../../pages/api/kra/file-tot.ts");
const { default: validatePin } = await import("../../pages/api/kra/validate-kra.ts");

function response() {
    return {
        status(code) { this.code = code; return this; },
        json(body) { this.body = body; return this; },
    };
}

function setup(role = "admin") {
    globalThis.kraTest.master = {
        user: { findUnique: async () => ({
            businessId: "business", role, status: "active",
        }) },
    };
    globalThis.kraTest.tenantLookups = 0;
    globalThis.kraTest.payload = null;
}

test("staff cannot file returns or overwrite KRA PIN details", async () => {
    setup("user");
    const filing = response();
    const validation = response();
    await fileTot({ method: "POST", body: { period: "2026-11" } }, filing);
    await validatePin({ method: "POST", body: { kraPin: "PIN" } }, validation);
    assert.equal(filing.code, 403);
    assert.equal(validation.code, 403);
    assert.equal(globalThis.kraTest.tenantLookups, 0);
});

test("filing preview and submission use the same server sales total", async () => {
    setup();
    let filter;
    globalThis.kraTest.tenant = {
        invoice: { aggregate: async (input) => {
            filter = input.where;
            return { _sum: { totalAmount: 100 } };
        } },
        kraDetails: { findUnique: async () => ({ kraPin: "PIN" }) },
        kraTotReturn: { create: async () => ({}) },
    };
    const preview = response();
    await fileTot({ method: "GET", query: { period: "2026-11" } }, preview);
    assert.equal(preview.code, 200);
    assert.equal(preview.body.totalSales, 100);
    assert.equal(filter.createdAt.gte.toISOString(), "2026-10-31T21:00:00.000Z");
    assert.equal(filter.createdAt.lt.toISOString(), "2026-11-30T21:00:00.000Z");

    const filing = response();
    await fileTot({ method: "POST", body: {
        period: "2026-11", expectedTotalSales: 100, totalSales: 1,
    } }, filing);
    assert.equal(filing.code, 200);
    assert.equal(globalThis.kraTest.payload.TAXPAYERDETAILS.GrossTurnover, 100);
});

test("filing stops when the previewed sales total is stale", async () => {
    setup();
    globalThis.kraTest.tenant = {
        invoice: { aggregate: async () => ({ _sum: { totalAmount: 100 } }) },
    };
    const res = response();
    await fileTot({ method: "POST", body: {
        period: "2026-11", expectedTotalSales: 90,
    } }, res);
    assert.equal(res.code, 409);
    assert.equal(globalThis.kraTest.payload, null);
});
