import net from "net";

export function isAllowedTenantDatabaseUrl(rawUrl: unknown): boolean {
    if (typeof rawUrl !== "string" || rawUrl !== rawUrl.trim() || /[\r\n]/.test(rawUrl)) {
        return false;
    }

    try {
        const url = new URL(rawUrl);
        if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
            return false;
        }

        const hostname = url.hostname.toLowerCase();
        if (!hostname || net.isIP(hostname) || url.hash) {
            return false;
        }

        const allowedHosts = (process.env.BYODB_ALLOWED_HOSTS ?? "")
            .split(",")
            .map(host => host.trim().toLowerCase())
            .filter(Boolean);
        if (!allowedHosts.includes(hostname)) {
            return false;
        }

        return !["host", "hostaddr", "socket", "options"].some(key => url.searchParams.has(key));
    } catch {
        return false;
    }
}
