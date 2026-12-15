import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  ConflictException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { hashPassword, verifyPassword } from '../../common/utils/password.util';
import * as crypto from 'crypto';
import { MembershipsService } from './memberships.service';
import { PrismaService } from '../../database/prisma.service';
import { MailService } from '../mail/mail.service';
import { otpEmail } from '../mail/templates/otp.template';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';

const OTP_TTL_MINUTES = 10;
const OTP_RESEND_SECONDS = 60; // one code per minute per email
const OTP_MAX_PER_HOUR = 5;
const OTP_MAX_ATTEMPTS = 5; // wrong guesses allowed per code
const VERIFICATION_TOKEN_TTL = '30m'; // time to finish the signup form
const RESET_LINK_TTL_HOURS = 48; // a Super Admin's reset link stays usable this long

/**
 * The tenant fields the web app needs to render a session: identity, plan,
 * branding and every feature flag.
 *
 * Shared because `getMe` is no longer the only place that loads them — a
 * session can now be on a business other than the one on the user row, and
 * both paths must return the same shape or the app would render a different
 * header depending on how it got there.
 */
/**
 * How many businesses one login may own.
 *
 * Not a technical limit — it is the point at which "a proprietor with a couple
 * of firms" stops being the thing being described, and an unbounded endpoint
 * that writes tenant rows stops being something to leave unbounded.
 */
const MAX_BUSINESSES_PER_LOGIN = 10;

const TENANT_PROFILE_SELECT = {
  id: true,
  name: true,
  slug: true,
  gstin: true,
  plan: true,
  subscriptionStatus: true,
  planExpiresAt: true,
  maxFreeInvoices: true,
  planPrice: true,
  upgradeRequested: true,
  logoUrl: true,
  customHeaderUrl: true,
  address: true,
  phone: true,
  bankAccountName: true,
  bankAccountNumber: true,
  bankIfsc: true,
  upiId: true,
  defaultNotes: true,
  googleReviewUrl: true,
  whatsappTemplate: true,
  appointmentTemplate: true,
  billingEnabled: true,
  productsEnabled: true,
  paymentsEnabled: true,
  reportsEnabled: true,
  purchasesEnabled: true,
  quotationsEnabled: true,
  salesOrdersEnabled: true,
  purchaseOrdersEnabled: true,
  creditNotesEnabled: true,
  debitNotesEnabled: true,
  challansEnabled: true,
  accountingEnabled: true,
  businessType: true,
  trackInventory: true,
  theme: true
} as const;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    private configService: ConfigService,
    private mailService: MailService,
    private memberships: MembershipsService,
  ) {}

  // ─── Register ─────────────────────────────────────────────────────────────
  async register(
    dto: RegisterDto,
    meta: { userAgent?: string; ipAddress?: string },
  ) {
    // Soft-deleted businesses free up their email for a fresh signup.
    const existingUser = await this.prisma.user.findFirst({
      where: { email: dto.email, deletedAt: null },
    });

    if (existingUser) {
      throw new ConflictException(
        'An account already exists with this email address. Please login instead.',
      );
    }

    await this.assertEmailVerified(dto.email, dto.emailVerificationToken);

    const slug = await this.generateUniqueSlug(dto.businessName);

    const passwordHash = await hashPassword(dto.password);

    const { tenant, user } = await this.prisma.$transaction(async (tx) => {
      const tenant = await tx.tenant.create({
        data: { name: dto.businessName, slug, phone: dto.phone },
      });

      const user = await tx.user.create({
        data: {
          tenantId: tenant.id,
          name: dto.ownerName,
          email: dto.email,
          passwordHash,
          role: 'ADMIN',
          emailVerifiedAt: new Date(),
        },
      });

      // Written in the same transaction as the user, not afterwards: a login
      // that exists with no membership can sign in and reach nothing, and the
      // migration's whole point was that no such window exists.
      await tx.tenantMembership.create({
        data: {
          userId: user.id,
          tenantId: tenant.id,
          role: 'ADMIN',
          isDefault: true,
        },
      });

      return { tenant, user };
    });

    const tokens = await this.generateTokens(user, meta);

    return {
      // Built by the same function as login and switchBusiness. It was correct
      // here by hand -- a brand-new tenant is both the user's own and their
      // only membership -- but a third copy of this payload is a third thing
      // to forget next time the session grows a field.
      user: await this.sessionUser(user, {
        tenantId: tenant.id,
        role: 'ADMIN',
      }),
      tokens,
    };
  }

  // ─── Email OTP (signup verification) ──────────────────────────────────────
  /**
   * Mails a fresh 6-digit code. Rate limited per email so the endpoint cannot be
   * used to spam someone's inbox, and the response never reveals whether the
   * address already has an account.
   */
  async sendEmailOtp(email: string) {
    const normalised = this.normaliseEmail(email);

    const existingUser = await this.prisma.user.findFirst({
      where: { email: normalised, deletedAt: null },
      select: { id: true },
    });
    if (existingUser) {
      throw new ConflictException(
        'An account already exists with this email address. Please login instead.',
      );
    }

    const now = new Date();

    const lastCode = await this.prisma.emailOtp.findFirst({
      where: { email: normalised, purpose: 'REGISTER' },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    if (lastCode) {
      const elapsed = (now.getTime() - lastCode.createdAt.getTime()) / 1000;
      if (elapsed < OTP_RESEND_SECONDS) {
        throw new BadRequestException(
          `Please wait ${Math.ceil(OTP_RESEND_SECONDS - elapsed)} seconds before requesting another code.`,
        );
      }
    }

    const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);
    const recentCount = await this.prisma.emailOtp.count({
      where: {
        email: normalised,
        purpose: 'REGISTER',
        createdAt: { gte: oneHourAgo },
      },
    });
    if (recentCount >= OTP_MAX_PER_HOUR) {
      throw new BadRequestException(
        'Too many codes requested for this email. Please try again after an hour.',
      );
    }

    const code = this.generateOtpCode();
    const expiresAt = new Date(now.getTime() + OTP_TTL_MINUTES * 60 * 1000);

    // Any older code for this email becomes unusable the moment a new one is sent.
    await this.prisma.$transaction([
      this.prisma.emailOtp.updateMany({
        where: { email: normalised, purpose: 'REGISTER', consumedAt: null },
        data: { consumedAt: now },
      }),
      this.prisma.emailOtp.create({
        data: {
          email: normalised,
          codeHash: this.hashToken(code),
          purpose: 'REGISTER',
          expiresAt,
        },
      }),
    ]);

    const brand = this.configService.get<string>('BRAND_NAME') ?? 'BillCraft';
    const { html, text } = otpEmail({
      code,
      brand,
      minutes: OTP_TTL_MINUTES,
    });

    try {
      await this.mailService.send({
        to: normalised,
        subject: `${code} is your ${brand} verification code`,
        html,
        text,
      });
    } catch (error) {
      this.logger.error(
        `Failed to send signup OTP to ${normalised}: ${(error as Error).message}`,
      );
      throw new BadRequestException(
        'Could not send the verification email. Please check the address or try again.',
      );
    }

    return {
      message: `Verification code sent to ${normalised}.`,
      expiresInSeconds: OTP_TTL_MINUTES * 60,
      resendAfterSeconds: OTP_RESEND_SECONDS,
    };
  }

  /**
   * Checks a code and hands back a short-lived token that `register` requires,
   * so the account can only be created for an address that was actually opened.
   */
  async verifyEmailOtp(email: string, code: string) {
    const normalised = this.normaliseEmail(email);
    const now = new Date();

    const record = await this.prisma.emailOtp.findFirst({
      where: { email: normalised, purpose: 'REGISTER', consumedAt: null },
      orderBy: { createdAt: 'desc' },
    });

    if (!record || record.expiresAt <= now) {
      throw new BadRequestException(
        'This code has expired. Please request a new one.',
      );
    }

    if (record.attempts >= OTP_MAX_ATTEMPTS) {
      await this.prisma.emailOtp.update({
        where: { id: record.id },
        data: { consumedAt: now },
      });
      throw new BadRequestException(
        'Too many incorrect attempts. Please request a new code.',
      );
    }

    if (record.codeHash !== this.hashToken(code)) {
      await this.prisma.emailOtp.update({
        where: { id: record.id },
        data: { attempts: { increment: 1 } },
      });
      throw new BadRequestException('Incorrect code. Please try again.');
    }

    await this.prisma.emailOtp.update({
      where: { id: record.id },
      data: { consumedAt: now },
    });

    const emailVerificationToken = this.jwtService.sign(
      { email: normalised, purpose: 'email_verify' },
      {
        secret: this.configService.getOrThrow('JWT_ACCESS_SECRET'),
        expiresIn: VERIFICATION_TOKEN_TTL,
      },
    );

    return { verified: true, emailVerificationToken };
  }

  // ─── Password reset links (Super Admin issued) ────────────────────────────
  /**
   * Mints a one-time link for a user. The raw token is returned ONCE (only to
   * the Super Admin who asked for it) and only its hash is stored, so a leaked
   * database row cannot be turned back into a working link. Any older unused
   * link for the same user dies here, so the newest link is the only live one.
   */
  async createPasswordResetToken(userId: string, createdById?: string) {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, deletedAt: null },
      include: { tenant: { select: { name: true, deletedAt: true } } },
    });

    if (!user) {
      throw new BadRequestException('User not found.');
    }
    if (user.tenant?.deletedAt) {
      throw new BadRequestException(
        'This business is suspended — restore it before resetting a password.',
      );
    }

    const token = crypto.randomBytes(32).toString('base64url');
    const now = new Date();
    const expiresAt = new Date(
      now.getTime() + RESET_LINK_TTL_HOURS * 60 * 60 * 1000,
    );

    await this.prisma.$transaction([
      this.prisma.passwordResetToken.updateMany({
        where: { userId, usedAt: null },
        data: { usedAt: now },
      }),
      this.prisma.passwordResetToken.create({
        data: {
          userId,
          tokenHash: this.hashToken(token),
          createdById: createdById ?? null,
          expiresAt,
        },
      }),
    ]);

    return {
      token,
      expiresAt,
      expiresInHours: RESET_LINK_TTL_HOURS,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        businessName: user.tenant?.name ?? null,
      },
    };
  }

  /**
   * What the set-password page shows before anything is typed: whose account
   * the link belongs to, so the user can see the email is theirs.
   */
  async getPasswordResetTarget(token: string) {
    const record = await this.findLivePasswordResetToken(token);

    return {
      email: record.user.email,
      name: record.user.name,
      businessName: record.user.tenant?.name ?? null,
      expiresAt: record.expiresAt,
    };
  }

  /**
   * Sets the new password, kills every existing session (an old device must not
   * stay logged in after a reset) and logs this user straight in.
   */
  async completePasswordReset(
    token: string,
    password: string,
    meta: { userAgent?: string; ipAddress?: string },
  ) {
    const record = await this.findLivePasswordResetToken(token);
    const now = new Date();

    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: record.userId },
        data: { passwordHash: await hashPassword(password) },
      }),
      this.prisma.passwordResetToken.update({
        where: { id: record.id },
        data: { usedAt: now },
      }),
      this.prisma.refreshToken.updateMany({
        where: { userId: record.userId, isRevoked: false },
        data: { isRevoked: true },
      }),
    ]);

    // Same payload as a normal login, so the web app can drop the user
    // straight into the dashboard.
    return this.login({ email: record.user.email, password } as LoginDto, meta);
  }

  /** One place that decides whether a reset link is still usable. */
  private async findLivePasswordResetToken(token: string) {
    const record = await this.prisma.passwordResetToken.findUnique({
      where: { tokenHash: this.hashToken(token) },
      include: {
        user: {
          include: { tenant: { select: { name: true, deletedAt: true } } },
        },
      },
    });

    if (!record || record.usedAt || record.expiresAt <= new Date()) {
      throw new BadRequestException(
        'This password link is no longer valid. Please ask for a new one.',
      );
    }
    if (!record.user.isActive || record.user.deletedAt) {
      throw new BadRequestException('This account is inactive.');
    }
    if (record.user.tenant?.deletedAt) {
      throw new BadRequestException('This business has been deactivated.');
    }

    return record;
  }

  // ─── Login ────────────────────────────────────────────────────────────────
  async login(dto: LoginDto, meta: { userAgent?: string; ipAddress?: string }) {
    const user = await this.prisma.user.findFirst({
      where: { email: dto.email, isActive: true, deletedAt: null },
      include: { tenant: true },
    });

    if (!user) {
      throw new UnauthorizedException('Incorrect email or password.');
    }

    const isPasswordValid = await verifyPassword(
      user.passwordHash,
      dto.password,
    );
    if (!isPasswordValid) {
      throw new UnauthorizedException('Incorrect email or password.');
    }

    if (user.tenant && user.tenant.deletedAt) {
      throw new UnauthorizedException('This account has been deactivated.');
    }

    // WHICH BUSINESS A SIGN-IN LANDS ON (roadmap Phase 4)
    //
    // The membership, not `User.tenantId`. For every login that exists today
    // these are the same row -- the migration backfilled one membership per
    // user -- so nothing changes for anyone until they own a second business.
    // A SUPER_ADMIN has no membership and keeps a null tenant, as before.
    const landing = user.tenantId
      ? await this.memberships.defaultFor(user.id)
      : null;

    if (user.tenantId && !landing) {
      throw new UnauthorizedException(
        'This login has no business it can act for. Please contact support.',
      );
    }

    const tokens = await this.generateTokens(
      {
        ...user,
        tenantId: landing ? landing.tenantId : null,
        role: landing ? landing.role : user.role,
      },
      meta,
    );

    return {
      user: await this.sessionUser(user, landing),
      tokens,
    };
  }

  // ─── Refresh ──────────────────────────────────────────────────────────────
  async refreshTokens(
    refreshToken: string,
    meta: { userAgent?: string; ipAddress?: string },
  ) {
    const tokenHash = this.hashToken(refreshToken);

    const storedToken = await this.prisma.refreshToken.findFirst({
      where: { tokenHash, isRevoked: false, expiresAt: { gt: new Date() } },
      include: { user: true },
    });

    if (!storedToken) {
      throw new UnauthorizedException(
        'Refresh token is invalid or expired. Please log in again.',
      );
    }

    if (!storedToken.user.isActive || storedToken.user.deletedAt) {
      throw new UnauthorizedException('Account is currently inactive.');
    }

    await this.prisma.refreshToken.update({
      where: { id: storedToken.id },
      data: { isRevoked: true },
    });

    // THE BUSINESS THE SESSION WAS ON, NOT THE ONE THE LOGIN WAS CREATED UNDER
    //
    // `generateTokens(storedToken.user)` would read `User.tenantId` and
    // silently move a proprietor who had switched to their second firm back to
    // their first, at whatever moment the access token happened to expire.
    // The refresh row already carries the business it was issued for, and
    // membership is re-checked here because access can be revoked between
    // issuing a refresh token and using it.
    const activeTenantId = storedToken.tenantId ?? storedToken.user.tenantId;
    const membership = activeTenantId
      ? await this.memberships.find(storedToken.userId, activeTenantId)
      : null;

    if (activeTenantId && !membership) {
      throw new UnauthorizedException(
        'Your access to that business has been removed. Please sign in again.',
      );
    }

    return this.generateTokens(
      {
        ...storedToken.user,
        tenantId: membership ? membership.tenantId : null,
        role: membership ? membership.role : storedToken.user.role,
      },
      meta,
    );
  }

  // ─── Logout ───────────────────────────────────────────────────────────────
  async logout(userId: string, refreshToken: string) {
    const tokenHash = this.hashToken(refreshToken);
    await this.prisma.refreshToken.updateMany({
      where: { userId, tokenHash },
      data: { isRevoked: true },
    });
  }

  async logoutAll(userId: string) {
    await this.prisma.refreshToken.updateMany({
      where: { userId, isRevoked: false },
      data: { isRevoked: true },
    });
  }

  // ─── Me ───────────────────────────────────────────────────────────────────
  /**
   * The signed-in user, as the whole web app reads it.
   *
   * `activeTenantId` is not optional ceremony. This used to return
   * `user.tenant` from the FK, which is the business the login was *created*
   * under — so after switching to a second firm, every request went to the
   * right books while this endpoint reported the wrong business name, feature
   * flags and plan. Dev showed it immediately: a switched session kept
   * operating correctly on business B while the header said business A, which
   * is worse than an error because nothing looks broken. The session decides,
   * and the session is the token.
   */
  async getMe(userId: string, activeTenantId?: string | null) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        tenantId: true,
        name: true,
        email: true,
        role: true,
        isActive: true,
        createdAt: true,
        tenant: { select: TENANT_PROFILE_SELECT },
      },
    });

    if (!user) throw new UnauthorizedException('User account not found.');

    // Same business as the token, or nothing to reconcile.
    if (!activeTenantId || activeTenantId === user.tenantId) {
      return {
        ...user,
        businesses: user.tenantId ? await this.memberships.list(userId) : [],
      };
    }

    const membership = await this.memberships.require(userId, activeTenantId);
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: activeTenantId },
      select: TENANT_PROFILE_SELECT,
    });

    if (!tenant) {
      throw new UnauthorizedException('That business no longer exists.');
    }

    return {
      ...user,
      tenantId: activeTenantId,
      // From the membership, for the same reason the JWT strategy takes it
      // from there: a person may own one firm and merely help with another.
      role: membership.role,
      tenant,
      businesses: await this.memberships.list(userId),
    };
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────
  private async generateTokens(
    user: { id: string; tenantId: string | null; email: string; role: string },
    meta: { userAgent?: string; ipAddress?: string },
  ) {
    const payload = {
      sub: user.id,
      tenantId: user.tenantId,
      email: user.email,
      role: user.role,
    };

    const accessToken = this.jwtService.sign(payload, {
      secret: this.configService.getOrThrow('JWT_ACCESS_SECRET'),
      expiresIn: '3650d',
    });

    const refreshToken = crypto.randomBytes(64).toString('hex');
    const tokenHash = this.hashToken(refreshToken);

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 30);

    await this.prisma.refreshToken.create({
      data: {
        userId: user.id,
        tenantId: user.tenantId,
        tokenHash,
        expiresAt,
        userAgent: meta.userAgent,
        ipAddress: meta.ipAddress,
      },
    });

    return { accessToken, refreshToken };
  }

  /**
   * The `user` object every session-issuing endpoint returns.
   *
   * ONE FUNCTION, BECAUSE THREE WAS ALREADY TWO TOO MANY. `login`, `register`
   * and `switchBusiness` each built this by hand from `user.tenant` — the
   * business the login was *created* under. Multi-company made that wrong in
   * all three at once: the token was issued for the membership's business
   * while the payload described the home one, so the app operated on the right
   * books under the wrong name. `getMe` had the same defect and dev caught it
   * there first. The lesson this codebase keeps relearning is that a value
   * two places compute is a value that will disagree, so the session's
   * business is computed here and nowhere else.
   */
  private async sessionUser(
    user: { id: string; tenantId: string | null; name: string; email: string; role: string },
    membership: { tenantId: string; role: string } | null,
  ) {
    const tenantId = membership?.tenantId ?? user.tenantId ?? null;

    const tenant = tenantId
      ? await this.prisma.tenant.findUnique({
          where: { id: tenantId },
          select: TENANT_PROFILE_SELECT,
        })
      : null;

    return {
      id: user.id,
      tenantId,
      name: user.name,
      email: user.email,
      // From the membership where there is one: a person may own one firm and
      // only help with another.
      role: membership?.role ?? user.role,
      tenant,
    };
  }

  // ─── Businesses this login can act for (roadmap Phase 4) ────────────────

  /** The switcher's list. */
  async businesses(userId: string) {
    return this.memberships.list(userId);
  }

  /**
   * Issues a session for another of this login's businesses.
   *
   * A fresh token pair rather than a mutable "current business" on the user
   * row. The token *is* the answer to "which books am I in", so two tabs can
   * sit in two businesses at once, and nothing can change which business a
   * request belongs to after that request has started. A column would have
   * made every in-flight request's tenant a race with a dropdown.
   */
  async switchBusiness(
    userId: string,
    tenantId: string,
    meta: { userAgent?: string; ipAddress?: string },
  ) {
    const membership = await this.memberships.require(userId, tenantId);

    const user = await this.prisma.user.findFirst({
      where: { id: userId, isActive: true, deletedAt: null },
      include: { tenant: true },
    });
    if (!user) throw new UnauthorizedException('User account not found.');

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
    });
    if (!tenant || tenant.deletedAt) {
      throw new UnauthorizedException('That business has been closed.');
    }

    const tokens = await this.generateTokens(
      { ...user, tenantId: membership.tenantId, role: membership.role },
      meta,
    );

    // The same `{ user, tokens }` shape login returns. A flat `...tokens` here
    // would have been a different contract from the one endpoint the web auth
    // store already knows how to read.
    return {
      user: await this.sessionUser(user, membership),
      tokens,
    };
  }

  /** Where this login lands at sign-in. */
  async setDefaultBusiness(userId: string, tenantId: string) {
    await this.memberships.setDefault(userId, tenantId);
    return this.memberships.list(userId);
  }

  /**
   * Adds a second business to an existing login.
   *
   * THE FEATURE, in one method: one proprietor, two firms, one password. Until
   * now this took a second signup with a second email, because both
   * user-creation paths refuse an address that already exists -- so people
   * either used a plus-address or gave up and kept the second firm's books in
   * a spreadsheet.
   *
   * Deliberately does NOT switch the session to the new business. Creating a
   * firm and moving into it are two decisions, and a user who adds next year's
   * company in March should not find their March invoices being raised against
   * it because the form helpfully redirected them.
   */
  async createBusiness(
    userId: string,
    dto: { businessName: string; phone?: string },
    actingRole?: string,
  ) {
    const name = dto.businessName?.trim();
    if (!name) {
      throw new BadRequestException('A business needs a name.');
    }

    // THE SIDEBAR HIDES THIS BUTTON FROM TEAM MEMBERS, WHICH IS NOT A RULE
    //
    // Hiding a control is a courtesy to the person looking at the screen and
    // nothing at all to anyone holding a token. Without the check here, an
    // accountant invited into someone else's books could create businesses
    // from that seat -- each one a fresh FREE tenant outside the inviter's
    // plan, and none of them anything the inviter agreed to.
    if (actingRole && actingRole !== 'ADMIN') {
      throw new ForbiddenException(
        'Only the owner of a business can add another one. You are signed in ' +
          'as a team member.',
      );
    }

    // A ceiling, because there is no legitimate shape of Indian SMB that
    // needs a hundred firms on one login, and without one this endpoint is a
    // way to write unlimited tenant rows.
    const owned = await this.prisma.tenantMembership.count({
      where: { userId, role: 'ADMIN', isActive: true, deletedAt: null },
    });
    if (owned >= MAX_BUSINESSES_PER_LOGIN) {
      throw new BadRequestException(
        `A single login can hold ${MAX_BUSINESSES_PER_LOGIN} businesses. ` +
          `If you genuinely need more, we would rather hear why than raise ` +
          `the number quietly.`,
      );
    }

    const user = await this.prisma.user.findFirst({
      where: { id: userId, isActive: true, deletedAt: null },
    });
    if (!user) throw new UnauthorizedException('User account not found.');

    const mine = await this.memberships.list(userId);
    if (mine.some((m) => m.name.trim().toLowerCase() === name.toLowerCase())) {
      throw new BadRequestException(
        `You already have a business called "${name}". Two businesses with ` +
          `the same name on one login is the fastest way to raise an invoice ` +
          `from the wrong one.`,
      );
    }

    const slug = await this.generateUniqueSlug(name);

    const tenant = await this.prisma.$transaction(async (tx) => {
      const created = await tx.tenant.create({
        data: { name, slug, phone: dto.phone ?? null },
      });

      await this.memberships.grant(userId, created.id, 'ADMIN', userId, tx);

      return created;
    });

    return {
      tenant: { id: tenant.id, name: tenant.name, slug: tenant.slug },
      businesses: await this.memberships.list(userId),
      note:
        'Created, and your session is still on the business you were in. ' +
        'Switch to it when you are ready to start billing from it.',
    };
  }

  private normaliseEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  private generateOtpCode(): string {
    return crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
  }

  /**
   * Signup is blocked unless the email was confirmed by OTP. Set
   * EMAIL_OTP_REQUIRED=false to turn the gate off (e.g. while the web build
   * that sends the token has not been deployed yet).
   */
  private async assertEmailVerified(email: string, token?: string) {
    const required =
      this.configService.get<string>('EMAIL_OTP_REQUIRED') !== 'false';

    if (!required) return;

    if (!token) {
      throw new BadRequestException(
        'Please verify your email address first.',
      );
    }

    let payload: { email?: string; purpose?: string };
    try {
      payload = this.jwtService.verify(token, {
        secret: this.configService.getOrThrow('JWT_ACCESS_SECRET'),
      });
    } catch {
      throw new BadRequestException(
        'Email verification expired. Please verify your email again.',
      );
    }

    if (
      payload.purpose !== 'email_verify' ||
      payload.email !== this.normaliseEmail(email)
    ) {
      throw new BadRequestException(
        'Email verification does not match this email address.',
      );
    }
  }

  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  private async generateUniqueSlug(businessName: string): Promise<string> {
    const slug = businessName
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, '')
      .replace(/\s+/g, '-')
      .slice(0, 50);

    let counter = 0;
    let candidate = slug;

    while (true) {
      const existing = await this.prisma.tenant.findUnique({
        where: { slug: candidate },
      });
      if (!existing) return candidate;
      candidate = `${slug}-${++counter}`;
    }
  }
}
