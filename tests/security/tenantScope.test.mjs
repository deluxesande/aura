import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

globalThis.tenantScopeTest = {};

const modules = {
    "@clerk/nextjs/server": "export const getAuth = () => ({ userId: 'caller' });",
    "@/utils/lib/prisma": `export const masterPrisma = new Proxy({}, {
            get: (_, key) => globalThis.tenantScopeTest.master[key],
        });
        export const getTenantPrisma = async () => globalThis.tenantScopeTest.tenant;`,
    "@/utils/lib/client": `export const prisma = new Proxy({}, {
        get: (_, key) => globalThis.tenantScopeTest.master[key],
    });`,
    "@/utils/server/audit": "export const logAction = async () => {};",
    formidable: `export default () => ({ parse: async () => [{}, {
        file: [{ filepath: "uploaded.xlsx" }],
    }] });`,
    fs: "export default { readFileSync: () => Buffer.from('workbook') };",
    xlsx: `export const read = () => ({ Sheets: {
        Categories: [], Customers: [], Products: [{ SKU: "SHARED", Name: "Product" }], Expenses: [],
    } });
    export const utils = { sheet_to_json: (sheet) => sheet };`,
};

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier in modules) {
            return {
                url: `data:text/javascript,${encodeURIComponent(modules[specifier])}`,
                shortCircuit: true,
            };
        }
        if (specifier.startsWith("./") && context.parentURL?.endsWith(".ts")) {
            return {
                url: pathToFileURL(resolve(fileURLToPath(new URL(".", context.parentURL)), specifier + ".ts")).href,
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

const { default: category } = await import("../../pages/api/category/[id].ts");
const { default: supplier } = await import("../../pages/api/suppliers/[id].ts");
const { default: importExcel } = await import("../../pages/api/import/excel.ts");
const { default: exportExcel } = await import("../../pages/api/download/excel.ts");

function response() {
    return {
        status(code) { this.code = code; return this; },
        json(body) { this.body = body; return this; },
        end() { return this; },
    };
}

function setup() {
    globalThis.tenantScopeTest.master = {
        user: { findUnique: async () => ({ id: "user", businessId: "business" }) },
    };
}

test("category read includes tenant scope", async () => {
    setup();
    let where;
    globalThis.tenantScopeTest.tenant = {
        category: { findFirst: async (input) => { where = input.where; return null; } },
    };
    const res = response();
    await category({ method: "GET", query: { id: "foreign-category" } }, res);
    assert.equal(res.code, 404);
    assert.deepEqual(where, { id: "foreign-category", businessId: "business" });
});

test("category update and delete include tenant scope", async () => {
    setup();
    const writes = [];
    globalThis.tenantScopeTest.tenant = {
        category: {
            update: async (input) => { writes.push(input.where); return { id: "category" }; },
            deleteMany: async (input) => { writes.push(input.where); return { count: 0 }; },
        },
    };
    await category({ method: "PUT", query: { id: "category" }, body: { name: "New" } }, response());
    await category({ method: "DELETE", query: { id: "category" } }, response());
    assert.deepEqual(writes, [
        { id: "category", businessId: "business" },
        { id: "category", businessId: "business" },
    ]);
});

test("supplier update rejects system-owned fields", async () => {
    setup();
    let updated = false;
    globalThis.tenantScopeTest.tenant = {
        supplier: { update: async () => { updated = true; } },
    };
    const res = response();
    await supplier({
        method: "PATCH", query: { id: "supplier" }, body: {
            name: "New", businessId: "other-business",
        },
    }, res);
    assert.equal(res.code, 400);
    assert.equal(updated, false);
});

test("only active admins can import spreadsheets", async () => {
    globalThis.tenantScopeTest.master = {
        user: { findUnique: async () => ({
            id: "user", businessId: "business", role: "user", status: "active",
        }) },
    };
    const res = response();
    await importExcel({ method: "POST" }, res);
    assert.equal(res.code, 403);
});

test("spreadsheet SKU collisions cannot update another business's product", async () => {
    globalThis.tenantScopeTest.master = {
        user: { findUnique: async () => ({
            id: "user", businessId: "business", role: "admin", status: "active",
        }) },
    };
    let productUpdated = false;
    globalThis.tenantScopeTest.tenant = {
        $transaction: async (run) => run({
            category: {
                findMany: async () => [{ id: "category", name: "General" }],
            },
            product: {
                findUnique: async () => ({ id: "foreign-product", businessId: "other" }),
                update: async () => { productUpdated = true; },
            },
        }),
    };
    const res = response();
    const originalError = console.error;
    console.error = () => {};
    try {
        await importExcel({ method: "POST" }, res);
    } finally {
        console.error = originalError;
    }
    assert.equal(res.code, 409);
    assert.equal(productUpdated, false);
});

test("store staff cannot export business-wide payment data", async () => {
    globalThis.tenantScopeTest.master = {
        user: { findUnique: async () => ({
            id: "user", businessId: "business", storeId: "store",
            role: "user", status: "active",
        }) },
    };
    globalThis.tenantScopeTest.tenant = new Proxy({}, {
        get: () => { throw new Error("Tenant data reached"); },
    });
    const res = response();
    await exportExcel({ method: "GET" }, res);
    assert.equal(res.code, 403);
});
