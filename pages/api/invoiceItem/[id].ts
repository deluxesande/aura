import type { NextApiRequest, NextApiResponse } from "next";
import { prisma } from "@/utils/lib/client";
import { getTenantPrisma } from "@/utils/lib/prisma";
import { getAuth } from "@clerk/nextjs/server";

async function getInvoiceItemById(req: NextApiRequest, res: NextApiResponse) {
    const id = Array.isArray(req.query.id) ? req.query.id[0] : req.query.id;
    const { userId } = getAuth(req);

    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    try {
        const user = await prisma.user.findUnique({
            where: { clerkId: userId },
            select: { businessId: true }
        });

        if (!user || !user.businessId) return res.status(404).json({ error: "User or business not found" });

        const tenantPrisma = await getTenantPrisma(user.businessId);

        const invoiceItem = await tenantPrisma.invoiceItem.findFirst({
            where: { id, businessId: user.businessId },
        });

        if (invoiceItem) {
            res.status(200).json(invoiceItem);
        } else {
            res.status(404).json({ message: "Invoice item not found" });
        }
    } catch (error) {
        res.status(500).json({ error: "Failed to fetch invoice item" });
    }
}

export default function handler(req: NextApiRequest, res: NextApiResponse) {
    switch (req.method) {
        case "GET":
            return getInvoiceItemById(req, res);
        default:
            // shortcut: invoice-item edits need transactional stock and total recalculation, restore this route when implemented.
            res.setHeader("Allow", ["GET"]);
            res.status(405).end(`Method ${req.method} Not Allowed`);
    }
}
