-- Multi-company (roadmap Phase 4): which businesses one login can act for.
--
-- Backfilled from the users table in the same migration, so there is no window
-- in which a user has no membership and therefore no access. Every existing
-- login keeps exactly the business and the role it has today.

CREATE TABLE "tenant_memberships" (
  "id"          TEXT NOT NULL,
  "userId"      TEXT NOT NULL,
  "tenantId"    TEXT NOT NULL,
  "role"        "Role" NOT NULL DEFAULT 'USER',
  "isDefault"   BOOLEAN NOT NULL DEFAULT false,
  "isActive"    BOOLEAN NOT NULL DEFAULT true,
  "invitedById" TEXT,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"   TIMESTAMP(3) NOT NULL,
  "deletedAt"   TIMESTAMP(3),

  CONSTRAINT "tenant_memberships_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "tenant_memberships_userId_tenantId_key"
  ON "tenant_memberships"("userId", "tenantId");
CREATE INDEX "tenant_memberships_userId_isActive_idx"
  ON "tenant_memberships"("userId", "isActive");
CREATE INDEX "tenant_memberships_tenantId_isActive_idx"
  ON "tenant_memberships"("tenantId", "isActive");

ALTER TABLE "tenant_memberships"
  ADD CONSTRAINT "tenant_memberships_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "tenant_memberships"
  ADD CONSTRAINT "tenant_memberships_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The backfill. One membership per user that belongs to a business, carrying
-- the role it already has, marked default because it is the only one.
--
-- Soft-deleted users are included deliberately: restoring one must not restore
-- a login with no access, and an inactive membership row costs nothing. The
-- SUPER_ADMIN, who has no tenantId, correctly gets no membership — the
-- platform owner reads tenant data through /admin, not by being a member.
INSERT INTO "tenant_memberships" ("id", "userId", "tenantId", "role", "isDefault", "isActive", "createdAt", "updatedAt")
SELECT
  gen_random_uuid()::text,
  u."id",
  u."tenantId",
  u."role",
  true,
  (u."deletedAt" IS NULL AND u."isActive"),
  u."createdAt",
  CURRENT_TIMESTAMP
FROM "users" u
WHERE u."tenantId" IS NOT NULL;
