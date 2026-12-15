import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Role } from '@prisma/client';

import { PrismaService } from '../../database/prisma.service';

/**
 * Which businesses a login can act for (roadmap Phase 4, multi-company).
 *
 * THE PROBLEM THIS SOLVES. One proprietor with two firms is the ordinary
 * Indian SMB shape — a trading company and a services arm, or a shop the
 * family runs under a second GSTIN — and until now it took two logins with two
 * passwords, because `User.tenantId` is a single column and both user-creation
 * paths refuse an email that already exists anywhere.
 *
 * WHY THIS IS THE RIGHT PLACE AND WHY IT IS CHEAP. Measured before building:
 * 186 endpoints read the tenant from `@CurrentUser()`, and every one of them
 * gets it from a single function — the JWT strategy's `validate`. So the
 * active business is decided in one place for the whole API, and switching
 * businesses is re-issuing a token rather than touching forty modules. That is
 * the whole reason this item is first in Phase 4: it is structurally cheaper
 * now than after payroll and CRM are built against a single-company shape.
 *
 * THE RULE ABOUT WHAT IS AUTHORITATIVE. A membership decides access and the
 * role within that business. `User.tenantId` and `User.role` keep their rows
 * but mean one narrower thing each — the business the login was created under
 * and the role it was created with — and nothing reads them for authorisation.
 * Written down here and on the model because this codebase has been bitten
 * seven times by a column that two things wrote and nothing reconciled.
 */
@Injectable()
export class MembershipsService {
  constructor(private prisma: PrismaService) {}

  /**
   * The businesses this login may act for, default first.
   *
   * Returns the figures the switcher needs and nothing else: a business list
   * is read on every page load, so it does not get to be a join across
   * invoices.
   */
  async list(userId: string) {
    const rows = await this.prisma.tenantMembership.findMany({
      where: { userId, isActive: true, deletedAt: null },
      include: {
        tenant: {
          select: {
            id: true,
            name: true,
            slug: true,
            gstin: true,
            stateCode: true,
            businessType: true,
            deletedAt: true,
          },
        },
      },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    });

    // A business that was closed keeps its membership row — the history of
    // who had access is worth more than the tidiness — but it is not offered.
    return rows
      .filter((m) => !m.tenant.deletedAt)
      .map((m) => ({
        membershipId: m.id,
        tenantId: m.tenant.id,
        name: m.tenant.name,
        slug: m.tenant.slug,
        gstin: m.tenant.gstin,
        stateCode: m.tenant.stateCode,
        businessType: m.tenant.businessType,
        role: m.role,
        isDefault: m.isDefault,
      }));
  }

  /**
   * The membership a sign-in should land on.
   *
   * Falls back to the oldest active one when no default is marked, which is
   * the state a row written before this table existed would be in. Returning
   * null rather than throwing: a SUPER_ADMIN has no membership by design, and
   * the platform owner reads tenant data through /admin instead.
   */
  async defaultFor(userId: string) {
    return this.prisma.tenantMembership.findFirst({
      where: { userId, isActive: true, deletedAt: null, tenant: { deletedAt: null } },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    });
  }

  /**
   * The gate. Resolves one membership, or refuses.
   *
   * Every token this API issues names a business, and this is what proves the
   * holder may act for it. It is called by the JWT strategy on every request,
   * so it stays a single indexed lookup.
   */
  async require(userId: string, tenantId: string) {
    const membership = await this.find(userId, tenantId);

    if (!membership) {
      throw new ForbiddenException(
        'You do not have access to this business, or it has been closed.',
      );
    }

    return membership;
  }

  /**
   * The same lookup as `require`, returning null instead of refusing.
   *
   * For the callers that have to distinguish "no access" from "no business
   * named" and say something different about each -- a refresh, where the
   * answer is "sign in again", not a 403 on an API call.
   */
  async find(userId: string, tenantId: string) {
    return this.prisma.tenantMembership.findFirst({
      where: {
        userId,
        tenantId,
        isActive: true,
        deletedAt: null,
        tenant: { deletedAt: null },
      },
    });
  }

  /** Marks one business as where this login lands at sign-in. */
  async setDefault(userId: string, tenantId: string) {
    await this.require(userId, tenantId);

    return this.prisma.$transaction(async (tx) => {
      // Cleared first, then set: "exactly one true per user" is not a
      // constraint Postgres can express without a partial unique index that
      // fights every reassignment, so it is maintained here instead.
      await tx.tenantMembership.updateMany({
        where: { userId, isDefault: true },
        data: { isDefault: false },
      });

      return tx.tenantMembership.update({
        where: { userId_tenantId: { userId, tenantId } },
        data: { isDefault: true },
      });
    });
  }

  /**
   * Adds a login to a business, or restores one that was revoked.
   *
   * Not public yet — the only caller is business creation. Inviting an
   * existing login into someone else's books is a different feature with a
   * consent question attached, and it does not get to arrive as a side effect
   * of this one.
   */
  async grant(
    userId: string,
    tenantId: string,
    role: Role,
    invitedById?: string | null,
    tx: any = this.prisma,
  ) {
    const existing = await tx.tenantMembership.findFirst({
      where: { userId, tenantId },
    });

    if (existing) {
      return tx.tenantMembership.update({
        where: { id: existing.id },
        data: { role, isActive: true, deletedAt: null },
      });
    }

    const first = await tx.tenantMembership.count({
      where: { userId, isActive: true, deletedAt: null },
    });

    return tx.tenantMembership.create({
      data: {
        userId,
        tenantId,
        role,
        invitedById: invitedById ?? null,
        // The first business a login has is where it lands; later ones are
        // added without moving the landing place out from under anyone.
        isDefault: first === 0,
      },
    });
  }

  /**
   * Revokes access, leaving the row.
   *
   * Refuses the last one. A login with no business is a login that can sign
   * in and see nothing, with no way back without support — and refusing here
   * is cheaper than explaining it later.
   */
  async revoke(userId: string, tenantId: string) {
    const membership = await this.prisma.tenantMembership.findFirst({
      where: { userId, tenantId, isActive: true, deletedAt: null },
    });
    if (!membership) throw new NotFoundException('No such membership.');

    const remaining = await this.prisma.tenantMembership.count({
      where: { userId, isActive: true, deletedAt: null, NOT: { tenantId } },
    });

    if (remaining === 0) {
      throw new BadRequestException(
        'That is the only business this login can reach. Removing it would ' +
          'leave an account that can sign in and see nothing.',
      );
    }

    const updated = await this.prisma.tenantMembership.update({
      where: { id: membership.id },
      data: { isActive: false },
    });

    // The landing place cannot be a business they can no longer reach.
    if (membership.isDefault) {
      const next = await this.defaultFor(userId);
      if (next) await this.setDefault(userId, next.tenantId);
    }

    return updated;
  }
}
