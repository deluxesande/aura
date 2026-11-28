import type { NextApiRequest, NextApiResponse } from "next";
import { getAuth } from "@clerk/nextjs/server";
import { masterPrisma, getTenantPrisma } from "@/utils/lib/prisma";
import * as XLSX from "xlsx";
import formidable from "formidable";
import fs from "fs";
import { UserFacingError } from "@/utils/server/errors";

export const config = {
    api: {
        bodyParser: false,
    },
};

const normalize = (val: any) => {
    if (val === null || val === undefined) return "";
    return String(val).trim().toLowerCase();
};

const cleanString = (val: any) => (val ? String(val).trim() : "");

const parseAmount = (val: any) => {
    if (!val) return 0;
    const str = String(val).replace(/,/g, "").trim();
    return parseFloat(str) || 0;
};

export default async function handler(
    req: NextApiRequest,
    res: NextApiResponse
) {
    if (req.method !== "POST") {
        return res.status(405).json({ error: "Method not allowed" });
    }

    try {
        const { userId: clerkUserId } = getAuth(req);
        if (!clerkUserId)
            return res.status(401).json({ error: "Unauthorized" });

        const currentUser = await masterPrisma.user.findUnique({
            where: { clerkId: clerkUserId },
            select: { id: true, businessId: true, storeId: true, role: true, status: true },
        });

        if (!currentUser || !currentUser.businessId) {
            return res.status(404).json({ error: "Business/User not found" });
        }
        if (currentUser.status !== "active" || currentUser.role.toLowerCase() !== "admin") {
            return res.status(403).json({ error: "Only active admins can import data" });
        }

        const internalUserId = currentUser.id;
        const businessId = currentUser.businessId;
        const userStoreId = currentUser.storeId;

        const form = formidable({});
        const [fields, files] = await form.parse(req);
        const uploadedFile = files.file?.[0];

        if (!uploadedFile) {
            return res.status(400).json({ error: "No file uploaded" });
        }

        const fileBuffer = fs.readFileSync(uploadedFile.filepath);
        const workbook = XLSX.read(fileBuffer, { type: "buffer" });

        const getSheetData = (sheetName: string) => {
            const sheet = workbook.Sheets[sheetName];
            return sheet ? XLSX.utils.sheet_to_json<any>(sheet) : [];
        };

        const categoriesData = getSheetData("Categories");
        const customersData = getSheetData("Customers");
        const productsData = getSheetData("Products");
        const expensesData = getSheetData("Expenses");

        const tenantPrisma = await getTenantPrisma(businessId);

        await tenantPrisma.$transaction(
            async (tx) => {
                // 1. Categories - Deduplicate and Upsert in Parallel
                const uniqueCategories = Array.from(new Map(
                    categoriesData.map(row => {
                        const name = cleanString(row["Name"] || row["Category Name"]);
                        return [normalize(name), { name, description: cleanString(row["Description"]) }];
                    })
                ).values()).filter(c => c.name);

                await Promise.all(uniqueCategories.map(cat => 
                    tx.category.upsert({
                        where: { name_createdBy: { name: cat.name, createdBy: clerkUserId } },
                        update: { description: cat.description },
                        create: {
                            name: cat.name,
                            description: cat.description,
                            createdBy: clerkUserId,
                            businessId: businessId,
                        },
                    })
                ));

                const allCategories = await tx.category.findMany({
                    where: { businessId },
                    select: { id: true, name: true },
                });
                const categoryMap = new Map(allCategories.map((c: any) => [normalize(c.name), c.id]));
                const defaultCategoryId = allCategories[0]?.id;

                // 2. Customers - Deduplicate and Upsert in Parallel
                const uniqueCustomers = Array.from(new Map(
                    customersData.map(row => {
                        const phone = cleanString(row["Phone Number"] || row["Phone"]);
                        return [phone, row];
                    })
                ).values()).filter(row => cleanString(row["Phone Number"] || row["Phone"]));

                const customerTasks = uniqueCustomers.map(row => {
                    const phone = cleanString(row["Phone Number"] || row["Phone"]);
                    return tx.customer.upsert({
                        where: { businessId_phoneNumber: { businessId, phoneNumber: phone } },
                        update: {
                            firstName: cleanString(row["First Name"] || row["Name"]?.split(" ")[0]),
                            lastName: cleanString(row["Last Name"] || row["Name"]?.split(" ").slice(1).join(" ")),
                            email: cleanString(row["Email"]),
                        },
                        create: {
                            firstName: cleanString(row["First Name"] || row["Name"]?.split(" ")[0]),
                            lastName: cleanString(row["Last Name"] || row["Name"]?.split(" ").slice(1).join(" ")),
                            email: cleanString(row["Email"]),
                            phoneNumber: phone,
                            businessId,
                            storeId: userStoreId,
                            createdById: internalUserId,
                        },
                    });
                });

                // 3. Products - Deduplicate and Upsert in Parallel
                const uniqueProducts = Array.from(new Map(
                    productsData.map(row => [cleanString(row["SKU"]), row])
                ).values()).filter(row => cleanString(row["SKU"]));

                const productTasks = uniqueProducts.map(async (row) => {
                    const sku = cleanString(row["SKU"]);
                    const catName = cleanString(row["Category"]);
                    const categoryId = categoryMap.get(normalize(catName)) || defaultCategoryId;

                    if (!categoryId) return;

                    const data = {
                        name: cleanString(row["Name"] || row["Product Name"]),
                        price: parseAmount(row["Price"]),
                        description: cleanString(row["Description"]),
                        categoryId,
                    };
                    const existing = await tx.product.findUnique({
                        where: { sku },
                        select: { id: true, businessId: true },
                    });
                    // shortcut: globally unique SKUs still reject reuse across businesses; add a business-scoped index before allowing shared SKUs.
                    if (existing && existing.businessId !== businessId) {
                        throw new UserFacingError("Product SKU is unavailable", 409);
                    }
                    const product = existing
                        ? await tx.product.update({
                            where: { id: existing.id, businessId },
                            data,
                        })
                        : await tx.product.create({
                            data: {
                                ...data,
                                sku,
                                businessId,
                                createdBy: clerkUserId,
                                inStock: true,
                            },
                        });

                    if (userStoreId) {
                        const qty = parseInt(row["Quantity"] || row["Qty"]) || 0;
                        await tx.storeInventory.upsert({
                            where: { storeId_productId: { storeId: userStoreId, productId: product.id } },
                            update: { quantity: { increment: qty > 0 ? qty : 0 } },
                            create: {
                                storeId: userStoreId,
                                productId: product.id,
                                quantity: qty > 0 ? qty : 0,
                                businessId: businessId,
                            },
                        });
                    }
                });

                // 4. Expenses - Create in Parallel
                const expenseTasks = expensesData.filter(row => cleanString(row["Title"])).map(row => 
                    tx.expense.create({
                        data: {
                            title: cleanString(row["Title"]),
                            category: cleanString(row["Category"] || "General"),
                            amount: parseAmount(row["Amount"]),
                            date: row["Date"] ? new Date(row["Date"]) : new Date(),
                            notes: cleanString(row["Notes"]),
                            businessId,
                            storeId: userStoreId,
                            createdById: internalUserId,
                        },
                    })
                );

                // Execute all independent tasks in parallel
                await Promise.all([...customerTasks, ...productTasks, ...expenseTasks]);
            },
            { timeout: 30000 }
        );

        return res.status(200).json({ message: "Data imported successfully" });
    } catch (error) {
        console.error("Import error:", error instanceof Error ? error.name : "Unknown error");
        if (error instanceof UserFacingError) {
            return res.status(error.status).json({ error: error.message });
        }
        return res.status(500).json({ error: "Failed to import data" });
    }
}
