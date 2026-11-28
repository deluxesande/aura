import type { NextApiRequest, NextApiResponse } from "next";
import { addCreatedBy } from "../middleware";
import { prisma } from "@/utils/lib/client";
import { getTenantPrisma } from "@/utils/lib/prisma";
import { notifyBusinessStaff } from "@/utils/server/novu";
import { verifyStoreAccess } from "@/utils/server/auth";

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
    const { invoiceId = null, productId, quantity } = req.body;
    const userId = req.body.createdBy; // Clerk ID

    const activeStoreHeader = req.headers["x-store-id"] as string;

    try {
        if (invoiceId !== null || typeof productId !== "string" || !Number.isSafeInteger(quantity) || quantity <= 0) {
            return res.status(400).json({ error: "Invalid invoice item" });
        }
        const user = await prisma.user.findUnique({
            where: { clerkId: userId },
            select: { role: true, storeId: true, businessId: true, status: true }
        });

        if (!user || !user.businessId || user.status !== "active") return res.status(404).json({ error: "User or business not found" });

        const bId = user.businessId;
        const tenantPrisma = await getTenantPrisma(bId);

        let targetStoreId = user.role === "admin" ? activeStoreHeader : (user.storeId as string);

        if (!targetStoreId || targetStoreId === "all" || targetStoreId === "All") {
            return res.status(400).json({ error: "No active store selected. Please select a branch first." });
        }

        // Verify store access to prevent leakage
        const validatedStoreId = await verifyStoreAccess(bId, targetStoreId);
        if (!validatedStoreId) {
            return res.status(403).json({ error: "Unauthorized store access" });
        }
        targetStoreId = validatedStoreId;

        // 1. Check if the inventory exists for this store
        const inventory = await tenantPrisma.storeInventory.findFirst({
            where: {
                storeId: targetStoreId,
                productId: productId,
                businessId: bId,
            },
            include: { Product: true }
        });

        if (!inventory || inventory.Product.businessId !== bId) {
            return res.status(400).json({ error: "Product not found in this store's inventory" });
        }

        // 2. Check if the store has enough quantity
        if (inventory.quantity < quantity) {
            return res
                .status(400)
                .json({ error: "Insufficient product quantity in this store" });
        }

        // 3. Update StoreInventory and global Product inStock status
        const [updatedInventory, updatedProduct, invoiceItem] = await tenantPrisma.$transaction([
            tenantPrisma.storeInventory.update({
                where: { id: inventory.id },
                data: { quantity: { decrement: quantity } },
            }),
            tenantPrisma.product.update({
                where: { id: productId },
                data: {
                    inStock: inventory.quantity - quantity === 0 ? false : undefined,
                },
            }),
            tenantPrisma.invoiceItem.create({
                data: {
                    invoiceId: null,
                    quantity,
                    price: inventory.Product.price,
                    productId,
                    businessId: bId,
                    createdBy: userId,
                },
            }),
        ]);

        // 5. Check if updated inventory quantity is at or below threshold (5)
        try {
            if (updatedInventory.quantity <= 5) {
                if (user.businessId) {
                    await notifyBusinessStaff({
                        businessId: user.businessId,
                        workflowId: "low-stock-alert",
                        payload: {
                            name: updatedProduct.name,
                            quantity: String(updatedInventory.quantity),
                        },
                    });
                }
            }
        } catch (notificationError) {
            console.error(
                "Failed to send stock notification:",
                notificationError
            );
        }

        res.status(201).json(invoiceItem);
    } catch (error) {
        console.error(error);
        res.status(400).json({ error: "Failed to add or update invoice item" });
    }
};

export const addInvoiceItem = addCreatedBy(handler);
