import type { NextApiRequest, NextApiResponse } from "next";
import { getAuth, clerkClient } from "@clerk/nextjs/server";
import { masterPrisma as prisma, getTenantPrisma } from "@/utils/lib/prisma";
import crypto from "crypto";
import { z } from "zod";
import { INVITABLE_ROLES } from "@/utils/server/invitationRoles";
import { UserFacingError } from "@/utils/server/errors";

const inviteSchema = z.object({
    email: z.email(),
    role: z.enum(INVITABLE_ROLES),
    storeId: z.uuid(),
});

export default async function handler(
    req: NextApiRequest,
    res: NextApiResponse,
) {
    if (req.method !== "POST") return res.status(405).end();

    const { userId: clerkId } = getAuth(req);
    if (!clerkId) return res.status(401).json({ error: "Unauthorized" });

    const parsed = inviteSchema.safeParse(req.body);
    if (!parsed.success) {
        return res.status(400).json({ error: "Enter a valid email, role, and branch" });
    }
    const { email, role, storeId } = parsed.data;

    try {
        const inviter = await prisma.user.findUnique({
            where: { clerkId },
            select: { businessId: true, role: true, status: true, storeId: true },
        });
        if (
            !inviter?.businessId ||
            inviter.status !== "active" ||
            !["admin", "manager"].includes(inviter.role.toLowerCase()) ||
            (inviter.role.toLowerCase() === "manager" &&
                (role === "manager" || inviter.storeId !== storeId))
        ) {
            return res.status(403).json({ error: "Forbidden: Insufficient permissions to invite team members." });
        }

        const tenantPrisma = await getTenantPrisma(inviter.businessId);
        const store = await tenantPrisma.store.findFirst({
            where: { id: storeId, businessId: inviter.businessId },
            select: { id: true },
        });
        if (!store) {
            return res.status(400).json({ error: "Please select a branch in your business." });
        }

        const token = crypto.randomBytes(32).toString("hex");
        const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

        const localInvitation = await prisma.$transaction(
            async (tx) => {
                // 1. Authoritatively identify the requestor
                const requestor = await tx.user.findUnique({
                    where: { clerkId },
                    select: { id: true, businessId: true, role: true, status: true, storeId: true },
                });

                if (
                    !requestor?.businessId ||
                    requestor.businessId !== inviter.businessId ||
                    requestor.status !== "active" ||
                    !["admin", "manager"].includes(requestor.role.toLowerCase()) ||
                    (requestor.role.toLowerCase() === "manager" &&
                        (role === "manager" || requestor.storeId !== storeId))
                ) {
                    throw new UserFacingError(
                        "Forbidden: Insufficient permissions to invite team members.",
                    );
                }

                // 2. CRITICAL: Lock the tenant record to prevent concurrent "Team Stuffing"
                await tx.business.update({
                    where: { id: requestor.businessId },
                    data: { updatedAt: new Date() },
                    select: { id: true }, // Keep the payload tiny, we only want the lock
                });

                // 3. Fetch current plan limits
                const subscription = await tx.subscription.findFirst({
                    where: { businessId: requestor.businessId },
                    select: { plan: true, status: true },
                    orderBy: { createdAt: "desc" },
                });

                if (
                    subscription?.status !== "ACTIVE" &&
                    subscription?.status !== "TRIALING"
                ) {
                    throw new UserFacingError(
                        "Active subscription required to invite users.",
                    );
                }

                // 4. Count current staff + pending invitations
                const [staffCount, invitationCount] = await Promise.all([
                    tx.user.count({
                        where: { businessId: requestor.businessId },
                    }),
                    tx.userInvitation.count({
                        where: {
                            businessId: requestor.businessId,
                            status: "pending",
                        },
                    }),
                ]);

                const teamLimits = { STARTER: 1, STANDARD: 5, PREMIUM: 100 };
                const maxTeam =
                    teamLimits[subscription.plan as keyof typeof teamLimits] ||
                    1;

                if (staffCount + invitationCount >= maxTeam) {
                    throw new UserFacingError(
                        `Team limit reached: Your ${subscription.plan} plan allows only ${maxTeam} member(s).`,
                    );
                }

                // 5. Validation: Check for existing users
                const existingUser = await tx.user.findUnique({
                    where: { email },
                });
                if (existingUser)
                    throw new UserFacingError("User already exists in the system.", 409);

                const existingInvitation = await tx.userInvitation.findFirst({
                    where: {
                        email,
                        businessId: requestor.businessId,
                        status: "pending",
                    },
                });

                if (existingInvitation)
                    throw new UserFacingError("Invitation already sent.", 409);

                // 6. Create DB invitation locally FIRST
                return await tx.userInvitation.create({
                    data: {
                        email,
                        role,
                        businessId: requestor.businessId,
                        storeId: storeId || null,
                        invitedBy: requestor.id,
                        token,
                        expiresAt,
                        status: "pending",
                    },
                    include: { Business: true },
                });
            },
            {
                timeout: 10000,
            },
        );

        let clerkInvitationId;

        try {
            const client = await clerkClient();
            const clerkInvitation = await client.invitations.createInvitation({
                emailAddress: email,
                redirectUrl: `${process.env.NEXT_PUBLIC_APP_URL}/auth/accept-invitation?token=${token}`,
                publicMetadata: {
                    role,
                    businessId: localInvitation.businessId,
                    businessName: localInvitation.Business.name,
                    invitationToken: token,
                },
            });
            clerkInvitationId = clerkInvitation.id;
        } catch {
            await prisma.userInvitation.delete({
                where: { id: localInvitation.id },
            });
            throw new UserFacingError("Failed to create invitation in Clerk", 502);
        }

        const finalInvitation = await prisma.userInvitation.update({
            where: { id: localInvitation.id },
            data: { clerkInvitationId },
            include: { Business: true },
        });

        return res.status(201).json({
            message: "Invitation sent successfully",
            invitation: {
                id: finalInvitation.id,
                email: finalInvitation.email,
                role: finalInvitation.role,
                businessName: finalInvitation.Business.name,
                expiresAt: finalInvitation.expiresAt,
                status: finalInvitation.status,
                clerkInvitationId: finalInvitation.clerkInvitationId,
            },
        });
    } catch (error) {
        console.error("User Invitation Error:", error instanceof Error ? error.name : "Unknown error");
        if (error instanceof UserFacingError) {
            return res.status(error.status).json({ error: error.message });
        }
        return res.status(500).json({ error: "Failed to send invitation" });
    }
}
