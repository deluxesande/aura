import { NextApiRequest, NextApiResponse } from "next";
import { getAuth } from "@clerk/nextjs/server";
import { PrismaClient } from "../../../prisma/generated/tenant";
import { masterPrisma } from "@/utils/lib/prisma";
import { isAllowedTenantDatabaseUrl } from "@/utils/server/tenantDatabaseUrl";

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
    if (req.method !== "POST") {
        return res.status(405).json({ error: "Method not allowed" });
    }

    const { userId } = getAuth(req);
    if (!userId) {
        return res.status(401).json({ error: "Unauthorized" });
    }

    const user = await masterPrisma.user.findUnique({
        where: { clerkId: userId },
        select: { businessId: true, role: true, status: true },
    });
    if (!user || !user.businessId || user.role.toLowerCase() !== "admin" || user.status !== "active") {
        return res.status(403).json({ error: "Forbidden" });
    }

    const business = await masterPrisma.business.findUnique({
        where: { id: user.businessId },
        select: { createdBy: true, subscriptions: {
            where: { status: { in: ["ACTIVE", "PAST_DUE", "TRIALING"] } },
            orderBy: { createdAt: "desc" },
            take: 1,
        } },
    });
    const plan = business?.subscriptions[0]?.plan;
    if (business?.createdBy !== userId || (plan !== "STANDARD" && plan !== "PREMIUM")) {
        return res.status(403).json({ error: "Forbidden" });
    }

    const url = req.body?.url;
    if (!isAllowedTenantDatabaseUrl(url)) {
        return res.status(400).json({ error: "Invalid or restricted database URL provided." });
    }

    const client = new PrismaClient({ datasources: { db: { url } } });
    try {
        await client.$connect();
        return res.status(200).json({ success: true, message: "Connection successful." });
    } catch {
        return res.status(400).json({ success: false, error: "Failed to connect to the provided database." });
    } finally {
        await client.$disconnect();
    }
}
