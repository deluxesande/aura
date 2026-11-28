import assert from "node:assert/strict";
import test from "node:test";
import { isAllowedTenantDatabaseUrl } from "../../utils/server/tenantDatabaseUrl.ts";

test("BYODB URLs require an explicitly allowed PostgreSQL hostname", () => {
    const previous = process.env.BYODB_ALLOWED_HOSTS;
    try {
        delete process.env.BYODB_ALLOWED_HOSTS;
        assert.equal(isAllowedTenantDatabaseUrl("postgresql://user:pass@db.example.com/app"), false);

        process.env.BYODB_ALLOWED_HOSTS = "db.example.com";
        assert.equal(isAllowedTenantDatabaseUrl("postgresql://user:pass@db.example.com:5432/app?sslmode=require"), true);
        assert.equal(isAllowedTenantDatabaseUrl("postgresql://user:pass@db.example.com.evil.org/app"), false);
        assert.equal(isAllowedTenantDatabaseUrl("postgresql://user:pass@127.0.0.1/app"), false);
        assert.equal(isAllowedTenantDatabaseUrl("postgresql://user:pass@[::1]/app"), false);
        assert.equal(isAllowedTenantDatabaseUrl("postgresql://user:pass@2130706433/app"), false);
        assert.equal(isAllowedTenantDatabaseUrl("postgresql://user:pass@db.example.com/app?host=localhost"), false);
        assert.equal(isAllowedTenantDatabaseUrl("http://db.example.com/app"), false);
    } finally {
        if (previous === undefined) {
            delete process.env.BYODB_ALLOWED_HOSTS;
        } else {
            process.env.BYODB_ALLOWED_HOSTS = previous;
        }
    }
});
