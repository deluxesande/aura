import { NextApiRequest, NextApiResponse } from "next";
import { clerkClient, getAuth } from "@clerk/nextjs/server";
import { prisma } from "@/utils/lib/client";
import { getTenantPrisma } from "@/utils/lib/prisma";
import { z } from "zod";

const downgradeSchema = z.object({
    planId: z.enum(["STARTER", "STANDARD"]),
    activeStaffIds: z.array(z.string()).optional(),
    activeStoreIds: z.array(z.string()).optional(),
});

export default async function handler(
    req: NextApiRequest,
    res: NextApiResponse,
) {
    if (req.method !== "POST") {
        return res.status(405).json({ error: "Method not allowed" });
    }

    try {
        const { userId: currentUserId } = getAuth(req);
        if (!currentUserId) {
            return res.status(401).json({ error: "Unauthorized" });
        }

        const currentUser = await prisma.user.findUnique({
            where: { clerkId: currentUserId },
            include: { Business: true },
        });

        if (!currentUser || currentUser.role !== "admin" || currentUser.status !== "active") {
            return res
                .status(403)
                .json({ error: "Only admins can update plans." });
        }

        if (!currentUser.businessId) {
            return res
                .status(400)
                .json({ error: "No business found for user." });
        }

        const { planId, activeStaffIds, activeStoreIds } = downgradeSchema.parse(req.body);
        const businessId = currentUser.businessId;

        const currentSubscription = await prisma.subscription.findFirst({
            where: { businessId, status: { in: ["ACTIVE", "TRIALING"] } },
            orderBy: { createdAt: "desc" },
            select: { plan: true },
        });
        const planRank = { STARTER: 0, STANDARD: 1, PREMIUM: 2 };
        if (!currentSubscription || planRank[planId] >= planRank[currentSubscription.plan]) {
            return res.status(400).json({ error: "Choose a lower plan." });
        }

        const targetPlan = planId;
        const staffLimit = planId === "STARTER" ? 1 : 5;
        const selectedStaff = activeStaffIds
            ? await prisma.user.findMany({
                where: { businessId, id: { in: activeStaffIds } },
                select: { id: true, status: true },
            })
            : await prisma.user.findMany({
                where: { businessId, status: "active" },
                select: { id: true, status: true },
            });
        if (activeStaffIds && (new Set(activeStaffIds).size !== activeStaffIds.length || selectedStaff.length !== activeStaffIds.length || selectedStaff.some(staff => staff.status !== "active"))) {
            return res.status(400).json({ error: "Choose active staff from this business." });
        }
        const keptStaffIds = new Set([...selectedStaff.map(staff => staff.id), currentUser.id]);
        const pendingInvites = await prisma.userInvitation.count({ where: { businessId, status: "pending" } });
        if (keptStaffIds.size + pendingInvites > staffLimit) {
            return res.status(409).json({ error: "Staff or pending invitations exceed the target plan limit." });
        }

        const staffToDeactivate = activeStaffIds
            ? await prisma.user.findMany({
                where: {
                    businessId,
                    status: "active",
                    id: { notIn: [...activeStaffIds, currentUser.id] },
                },
                select: { clerkId: true },
            })
            : [];
        const clerk = await clerkClient();
        const bannedIds: string[] = [];
        let masterUpdated = false;
        try {
            for (const staff of staffToDeactivate) {
                await clerk.users.banUser(staff.clerkId);
                bannedIds.push(staff.clerkId);
            }

        // 1. Update Master Database (Subscription and Users)
        await prisma.$transaction(async (tx) => {
            await tx.subscription.updateMany({
                where: {
                    businessId: businessId,
                    status: { in: ["ACTIVE", "TRIALING"] },
                },
                data: {
                    status: "CANCELED",
                    currentPeriodEnd: new Date(),
                },
            });

            await tx.subscription.create({
                data: {
                    businessId: businessId,
                    plan: targetPlan,
                    status: "ACTIVE",
                    currentPeriodStart: new Date(),
                    currentPeriodEnd: new Date(
                        new Date().setMonth(new Date().getMonth() + 1),
                    ),
                },
            });

            if (activeStaffIds && Array.isArray(activeStaffIds)) {
                await tx.user.updateMany({
                    where: {
                        businessId: businessId,
                        id: { in: activeStaffIds },
                    },
                    data: { status: "active" },
                });

                await tx.user.updateMany({
                    where: {
                        businessId: businessId,
                        id: { notIn: [...activeStaffIds, currentUser.id] },
                    },
                    data: { status: "inactive" },
                });
            }
        });
        masterUpdated = true;

        // 2. Update Tenant Database (Stores)
        if (activeStoreIds && Array.isArray(activeStoreIds)) {
            const tenantPrisma = await getTenantPrisma(businessId);
            await tenantPrisma.$transaction(async (tx) => {
                await tx.store.updateMany({
                    where: {
                        businessId: businessId,
                        id: { in: activeStoreIds },
                    },
                    data: { isActive: true },
                });

                await tx.store.updateMany({
                    where: {
                        businessId: businessId,
                        id: { notIn: activeStoreIds },
                    },
                    data: { isActive: false },
                });
            });
        }
        } catch (error) {
            if (!masterUpdated) {
                await Promise.allSettled(bannedIds.map(id => clerk.users.unbanUser(id)));
            }
            throw error;
        }

        return res.status(200).json({
            success: true,
            message: "Plan updated successfully",
        });
    } catch (error) {
        if (error instanceof z.ZodError) {
            return res.status(400).json({
                error: "Validation failed",
                details: error.issues,
            });
        }

        console.error("Downgrade API Error:", error);
        return res.status(500).json({
            error: "Internal server error",
        });
    }
}
