import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

globalThis.invoiceIntegrity = {};

const modules = {
    "../middleware": "export const addCreatedBy = handler => handler;",
    "@clerk/nextjs/server": "export const getAuth = () => ({ userId: 'clerk' });",
    "@novu/api": "export class Novu { async trigger() {} }",
    "@/utils/server/auth": "export const verifyStoreAccess = async () => 'store';",
    "@/utils/subscription/checkSubscription": "export const checkSubscription = async () => ({ authorized: true, businessId: 'business' });",
    "@/utils/server/audit": "export const logAction = async () => {};",
    "@/utils/typesDefinitions": "export const InvoiceItem = null;",
    "@/utils/lib/prisma": `export const masterPrisma = new Proxy({}, {
        get: (_, key) => globalThis.invoiceIntegrity.master[key],
    });
    export const getTenantPrisma = async () => globalThis.invoiceIntegrity.tenant;`,
};

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier in modules) {
            return { url: `data:text/javascript,${encodeURIComponent(modules[specifier])}`, shortCircuit: true };
        }
        return nextResolve(specifier, context);
    },
});

const { default: createBatch } = await import("../../pages/api/invoice/create-batch.ts");
const { addInvoice } = await import("../../pages/api/invoice/post.ts");

test("checkout ignores client prices and totals", async () => {
    let invoiceData;
    let itemData;
    globalThis.invoiceIntegrity.master = {
        user: {
            findUnique: async () => ({ businessId: "business", status: "active", role: "admin", firstName: "A", lastName: "B" }),
            findMany: async () => [],
        },
    };
    globalThis.invoiceIntegrity.tenant = {
        $transaction: async callback => callback({
            product: { findMany: async () => [{ id: "product", businessId: "business", type: "TEMPLATE", price: 50, storeInventories: [] }] },
            invoice: { create: async ({ data }) => { invoiceData = data; return { id: "invoice", ...data }; } },
            invoiceItem: { createMany: async ({ data }) => { itemData = data; } },
        }),
    };
    const res = {
        status(code) { this.code = code; return this; },
        json(body) { this.body = body; return this; },
    };
    await createBatch({
        body: {
            cartItems: [{ productId: "product", quantity: 2, price: 1 }],
            totalAmount: 1,
            paymentType: "CASH",
            createdBy: "clerk",
        },
        headers: { "x-store-id": "store" },
    }, res);
    assert.equal(res.code, 201);
    assert.equal(invoiceData.totalAmount, 100);
    assert.equal(itemData[0].price, 50);
});

test("checkout rejects negative quantities before accessing data", async () => {
    globalThis.invoiceIntegrity.master = new Proxy({}, { get: () => { throw new Error("Database reached"); } });
    const res = {
        status(code) { this.code = code; return this; },
        json(body) { this.body = body; return this; },
    };
    await createBatch({ body: { cartItems: [{ productId: "product", quantity: -1 }] } }, res);
    assert.equal(res.code, 400);
});

test("staged invoice uses server item prices and links once", async () => {
    let invoiceData;
    let linked;
    globalThis.invoiceIntegrity.master = {
        user: {
            findUnique: async () => ({ id: "staff", clerkId: "clerk", businessId: "business", status: "active", role: "admin", firstName: "A", lastName: "B" }),
            findMany: async () => [],
        },
    };
    globalThis.invoiceIntegrity.tenant = {
        invoiceItem: { findMany: async () => [{ id: "item", businessId: "business", quantity: 2, price: 50, Product: { businessId: "business" } }] },
        $transaction: async callback => callback({
            invoice: { create: async ({ data }) => { invoiceData = data; return { id: "invoice", ...data }; } },
            invoiceItem: { updateMany: async ({ where }) => { linked = where; return { count: 1 }; } },
        }),
    };
    const res = {
        status(code) { this.code = code; return this; },
        json(body) { this.body = body; return this; },
    };
    await addInvoice({
        body: { invoiceItems: [{ id: "item", quantity: 999 }], totalAmount: 1, paymentType: "CASH", createdBy: "clerk" },
        headers: { "x-store-id": "store" },
        socket: {},
    }, res);
    assert.equal(res.code, 201);
    assert.equal(invoiceData.totalAmount, 100);
    assert.equal(linked.businessId, "business");
    assert.equal(linked.invoiceId, null);
});
