import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

globalThis.tenantMigrationQueries = {};
globalThis.tenantMigrationCategories = true;
globalThis.tenantMigrationWrites = [];

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === "../../prisma/generated/tenant") {
            return {
                url: `data:text/javascript,${encodeURIComponent(`
                    export class PrismaClient {
                        constructor({ datasources }) {
                            const isSource = datasources.db.url === "source";
                            return new Proxy({ $disconnect: async () => {} }, {
                                get(target, key) {
                                    if (key in target) return target[key];
                                    return {
                                        findMany: async ({ where }) => {
                                            if (!isSource) throw new Error("Target read was unexpected");
                                            globalThis.tenantMigrationQueries[key] = where;
                                            if (key === "store") return [{ id: "store", businessId: "business" }];
                                            if (key === "product") return [{ id: "product", businessId: "business", categoryId: "category", parentId: null }];
                                            if (key === "category" && globalThis.tenantMigrationCategories) return [{ id: "category", businessId: "business" }];
                                            return [];
                                        },
                                        createMany: async () => { globalThis.tenantMigrationWrites.push(key); },
                                    };
                                },
                            });
                        }
                    }
                `)}`,
                shortCircuit: true,
            };
        }
        return nextResolve(specifier, context);
    },
});

const { syncBusinessData } = await import("../../utils/lib/syncData.ts");

test("migration rejects a product linked to a foreign category before writing", async () => {
    globalThis.tenantMigrationCategories = false;
    globalThis.tenantMigrationWrites = [];
    const originalError = console.error;
    console.error = () => {};
    try {
        await assert.rejects(syncBusinessData("source", "target", "business"), /another business/);
    } finally {
        console.error = originalError;
        globalThis.tenantMigrationCategories = true;
    }
    assert.deepEqual(globalThis.tenantMigrationWrites, []);
});

test("tenant migration selects only target-business records and relations", async () => {
    await syncBusinessData("source", "target", "business");
    const queries = globalThis.tenantMigrationQueries;
    for (const model of ["product", "category", "invoice"]) {
        assert.deepEqual(queries[model], { businessId: "business" });
    }
    for (const model of ["productAttributeValue", "storeInventory", "purchaseOrderItem", "invoiceItem", "reconciliationItem"]) {
        assert.equal(queries[model].businessId, "business");
    }
    assert.deepEqual(queries.stockTransfer, {
        originStoreId: { in: ["store"] },
        destStoreId: { in: ["store"] },
        productId: { in: ["product"] },
        CreatedBy: { businessId: "business" },
    });
});
