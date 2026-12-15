import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../database/prisma.service';
import { MembershipsService } from '../memberships.service';

export interface JwtPayload {
  sub: string;
  tenantId: string | null;
  email: string;
  role: string;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    private configService: ConfigService,
    private prisma: PrismaService,
    private memberships: MembershipsService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: configService.getOrThrow<string>('JWT_ACCESS_SECRET'),
    });
  }

  /**
   * THE ONE PLACE THE ACTIVE BUSINESS IS DECIDED.
   *
   * 186 endpoints read `@CurrentUser().tenantId`, and all of them get it from
   * here. Before multi-company this matched the token's tenant against
   * `User.tenantId` and returned the column, which pinned a login to the
   * business it was created under. Now the token names the business and a
   * membership proves the holder may act for it, so the same 186 endpoints
   * work unchanged for a proprietor with two firms.
   *
   * The role comes from the membership too, not from `User.role`: a person is
   * ADMIN of the firm they own and may be only a USER in another, and reading
   * the user's own role would hand them their home permissions everywhere.
   */
  async validate(payload: JwtPayload) {
    const user = await this.prisma.user.findFirst({
      where: { id: payload.sub, isActive: true, deletedAt: null },
    });

    if (!user) {
      throw new UnauthorizedException(
        'User account not found or is currently inactive.',
      );
    }

    // The platform owner has no business and no membership, by design: they
    // read tenant data through /admin rather than by being a member of
    // everything.
    if (!payload.tenantId) {
      if (user.tenantId) {
        throw new UnauthorizedException(
          'This session names no business. Please sign in again.',
        );
      }
      return {
        id: user.id,
        tenantId: null,
        email: user.email,
        role: user.role,
      };
    }

    const membership = await this.memberships.require(user.id, payload.tenantId);

    return {
      id: user.id,
      tenantId: membership.tenantId,
      email: user.email,
      role: membership.role,
    };
  }
}
