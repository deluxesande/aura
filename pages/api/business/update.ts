import { getAuth } from "@clerk/nextjs/server";
import { NextApiRequest, NextApiResponse } from "next";
import { masterPrisma as prisma, invalidateTenantClient } from "@/utils/lib/prisma";
import { encrypt, decrypt } from "@/utils/crypto";
import { logAction } from "@/utils/server/audit";
import { syncAllBusinessUsersToTenant } from "@/utils/lib/syncUser";
import { syncBusinessData } from "@/utils/lib/syncData";
import { isAllowedTenantDatabaseUrl } from "@/utils/server/tenantDatabaseUrl";
import { exec } from "child_process";
import util from "util";
import { z } from "zod";

const execAsync = util.promisify(exec);

const updateBusinessSchema = z.object({
    name: z.string().optional(),
    email: z.string().email().optional().nullable(),
    phone: z.string().optional().nullable(),
    address: z.string().optional().nullable(),
    logo: z.string().url().optional().nullable(),
    mpesaConsumerKey: z.string().optional().nullable(),
    mpesaConsumerSecret: z.string().optional().nullable(),
    mpesaPassKey: z.string().optional().nullable(),
    mpesaShortCode: z.string().optional().nullable(),
    tenantMode: z.enum(["SHARED", "BYODB"]).optional(),
    tenantDatabaseUrl: z.string().optional().nullable(),
}).strict();

export const updateBusiness = async (
    req: NextApiRequest,
    res: NextApiResponse,
) => {
    try {
        const user = getAuth(req);

        if (!user.userId) {
            return res.status(401).json({ error: "Unauthorized" });
        }

        // Validate request body
        const validation = updateBusinessSchema.safeParse(req.body);
        if (!validation.success) {
            return res.status(400).json({ 
                error: "Invalid request body", 
                details: validation.error.format() 
            });
        }

        const id = Array.isArray(req.query.id) ? req.query.id[0] : req.query.id;

        const {
            name,
            email,
            phone,
            address,
            logo,
            mpesaConsumerKey,
            mpesaConsumerSecret,
            mpesaPassKey,
            mpesaShortCode,
            tenantMode,
            tenantDatabaseUrl,
        } = validation.data;

        if (!id) {
            return res
                .status(400)
                .json({ error: "Invalid or missing business ID" });
        }

        const existingBusiness = await prisma.business.findUnique({
            where: { id },
            select: { 
                id: true, 
                createdBy: true, 
                isConfigured: true, 
                tenantMode: true, 
                tenantDatabaseUrl: true,
                subscriptions: {
                    where: {
                        status: { in: ["ACTIVE", "PAST_DUE", "TRIALING"] },
                    },
                    orderBy: { createdAt: "desc" },
                    take: 1,
                }
            },
        });

        if (!existingBusiness) {
            return res.status(404).json({ error: "Business not found" });
        }

        if (existingBusiness.createdBy !== user.userId) {
            return res.status(403).json({
                error: "Forbidden: Only the business administrator can perform this action.",
            });
        }

        const activeSubscription = existingBusiness.subscriptions[0];
        const isPaidPlan = activeSubscription && (activeSubscription.plan === "STANDARD" || activeSubscription.plan === "PREMIUM");

        const currentUser = await prisma.user.findUnique({
            where: { clerkId: user.userId },
            select: { id: true, businessId: true, role: true, status: true }
        });
        if (!currentUser || currentUser.businessId !== id || currentUser.role.toLowerCase() !== "admin" || currentUser.status !== "active") {
            return res.status(403).json({ error: "Forbidden" });
        }

        const updateData: any = {
            name,
            logo,
            email: email || null,
            address: address || null,
        };

        const changedFields: string[] = [];
        if (name) changedFields.push("name");
        if (email) changedFields.push("email");
        if (address) changedFields.push("address");
        if (logo) changedFields.push("logo");

        let syncSourceUrl: string | undefined;
        let syncTargetUrl: string | undefined;
        let migrationRequired = false;

        if (tenantMode === "BYODB" && !tenantDatabaseUrl) {
            return res.status(400).json({ error: "Database URL is required for BYODB." });
        }

        // BYODB Logic with Security Fixes
        if (tenantMode === "BYODB" && tenantDatabaseUrl) {
            if (!isPaidPlan) {
                return res.status(403).json({ error: "BYODB configuration is only available on paid plans." });
            }

            // SSRF Protection
            if (!isAllowedTenantDatabaseUrl(tenantDatabaseUrl)) {
                return res.status(400).json({ error: "Invalid or restricted database URL provided." });
            }

            console.log("Pushing schema to BYO database...");
            try {
                // Remove --accept-data-loss and add timeout
                await execAsync("npx prisma db push --schema=./prisma/schema.tenant.prisma", {
                    env: { ...process.env, DATABASE_URL: tenantDatabaseUrl },
                    timeout: 30000 // 30 second timeout
                });
                
                // If push succeeds, mark as configured and update URL
                updateData.tenantMode = "BYODB";
                updateData.isConfigured = true;
                updateData.tenantDatabaseUrl = encrypt(tenantDatabaseUrl);
                changedFields.push("tenantMode", "tenantDatabaseUrl", "isConfigured");

                const previousUrl = existingBusiness.tenantMode === "BYODB" && existingBusiness.tenantDatabaseUrl
                    ? decrypt(existingBusiness.tenantDatabaseUrl)
                    : process.env.DATABASE_URL;
                if (previousUrl !== tenantDatabaseUrl) {
                    migrationRequired = true;
                    syncSourceUrl = previousUrl;
                    syncTargetUrl = tenantDatabaseUrl;
                }
            } catch {
                console.error("Failed to push tenant schema");
                return res.status(500).json({ error: "Failed to initialize tables in BYO database. Ensure the database is accessible and permissions are correct." });
            }
        } else if (tenantMode === "SHARED" && existingBusiness.tenantMode === "BYODB") {
            updateData.tenantMode = "SHARED";
            updateData.tenantDatabaseUrl = null;
            updateData.isConfigured = false; // Reset to false for shared as it's the default plane
            changedFields.push("tenantMode", "tenantDatabaseUrl", "isConfigured");
            
            migrationRequired = true;
            if (existingBusiness.tenantDatabaseUrl) {
                syncSourceUrl = decrypt(existingBusiness.tenantDatabaseUrl);
                syncTargetUrl = process.env.DATABASE_URL;
            }
        }

        if (mpesaConsumerKey !== undefined) {
            updateData.mpesaConsumerKey = mpesaConsumerKey
                ? encrypt(mpesaConsumerKey)
                : null;
            changedFields.push("mpesaConsumerKey");
        }
        if (mpesaConsumerSecret !== undefined) {
            updateData.mpesaConsumerSecret = mpesaConsumerSecret
                ? encrypt(mpesaConsumerSecret)
                : null;
            changedFields.push("mpesaConsumerSecret");
        }
        if (mpesaPassKey !== undefined) {
            updateData.mpesaPassKey = mpesaPassKey ? encrypt(mpesaPassKey) : null;
            changedFields.push("mpesaPassKey");
        }
        if (mpesaShortCode !== undefined) {
            updateData.mpesaShortCode = mpesaShortCode || null;
            changedFields.push("mpesaShortCode");
        }

        if (migrationRequired) {
            if (!syncSourceUrl || !syncTargetUrl) {
                return res.status(500).json({ error: "Database migration cannot start without both database connections." });
            }
            if (existingBusiness.tenantMode === "BYODB" && !isAllowedTenantDatabaseUrl(syncSourceUrl)) {
                return res.status(400).json({ error: "Existing database URL is no longer allowed." });
            }
        }

        if (syncSourceUrl && syncTargetUrl) {
            try {
                await syncAllBusinessUsersToTenant(id, syncTargetUrl);
                await syncBusinessData(syncSourceUrl, syncTargetUrl, id);
            } catch (syncError) {
                console.error("Database migration failed");
                return res.status(500).json({ error: "Database migration failed. Business settings were not changed." });
            }
        }

        const updatedBusiness = await prisma.business.update({
            where: { id: id },
            data: updateData,
        });

        // Invalidate the cached tenant client so the next request uses the fresh database details
        invalidateTenantClient(id);

        // Log Audit Action
        if (currentUser) {
            await logAction({
                action: "UPDATE_BUSINESS_SETTINGS",
                entityType: "BUSINESS",
                entityId: id,
                details: { changedFields },
                userId: currentUser.id,
                businessId: id,
                ipAddress: req.headers["x-forwarded-for"] as string || req.socket.remoteAddress,
                userAgent: req.headers["user-agent"],
            });
        }

        const safeResponse = {
            ...updatedBusiness,
            mpesaConsumerKey: updatedBusiness.mpesaConsumerKey
                ? "********"
                : null,
            mpesaConsumerSecret: updatedBusiness.mpesaConsumerSecret
                ? "********"
                : null,
            mpesaPassKey: updatedBusiness.mpesaPassKey ? "********" : null,
            tenantDatabaseUrl: updatedBusiness.tenantDatabaseUrl ? "********" : null,
        };

        res.status(200).json(safeResponse);
    } catch (error: any) {
        // Log only the message — this handler holds tenantDatabaseUrl / M-Pesa
        // secrets, so never dump the full error object (may carry query params).
        console.error("Update Business Error:", error?.code ?? "unknown");
        if (error.code === "P2002" && error.meta?.target?.includes("email")) {
            return res.status(409).json({
                error: "This email is already in use by another business.",
            });
        }

        res.status(500).json({ error: "Failed to update business" });
    }
};
