import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import * as crypto from 'crypto';
import { AuthService } from './auth.service';
import { PrismaService } from '../../database/prisma.service';
import { MailService } from '../mail/mail.service';
import { hashPassword } from '../../common/utils/password.util';
import { LoginDto } from './dto/login.dto';

const sha256 = (value: string) =>
  crypto.createHash('sha256').update(value).digest('hex');

describe('AuthService', () => {
  let service: AuthService;
  let prisma: {
    user: { findFirst: jest.Mock; findUnique: jest.Mock; update: jest.Mock };
    tenant: { findUnique: jest.Mock };
    refreshToken: {
      create: jest.Mock;
      findFirst: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
    emailOtp: {
      findFirst: jest.Mock;
      count: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
    passwordResetToken: {
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
    };
    $transaction: jest.Mock;
  };
  let jwtService: { sign: jest.Mock; verify: jest.Mock };
  let configService: { get: jest.Mock; getOrThrow: jest.Mock };
  let mailService: { send: jest.Mock };

  // One real argon2id hash, computed once: it lets the password-verification
  // tests exercise the actual hashing code rather than a stub of it.
  const correctPassword = 'correct-horse-battery';
  let passwordHash: string;

  beforeAll(async () => {
    passwordHash = await hashPassword(correctPassword);
  });

  const activeUser = () => ({
    id: 'user-1',
    tenantId: 'tenant-1',
    name: 'Owner',
    email: 'owner@example.com',
    role: 'ADMIN',
    passwordHash,
    isActive: true,
    deletedAt: null,
    tenant: {
      id: 'tenant-1',
      name: 'Acme',
      slug: 'acme',
      deletedAt: null,
    },
  });

  beforeEach(async () => {
    prisma = {
      user: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
      tenant: { findUnique: jest.fn() },
      refreshToken: {
        create: jest.fn().mockResolvedValue({}),
        findFirst: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      emailOtp: {
        findFirst: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn(),
      },
      passwordResetToken: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      $transaction: jest.fn(async (arg: any) =>
        typeof arg === 'function' ? arg(prisma) : Promise.all(arg),
      ),
    };

    jwtService = {
      sign: jest.fn().mockReturnValue('signed-jwt'),
      verify: jest.fn(),
    };
    configService = {
      get: jest.fn().mockReturnValue(undefined),
      getOrThrow: jest.fn().mockReturnValue('test-access-secret'),
    };
    mailService = { send: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: prisma },
        { provide: JwtService, useValue: jwtService },
        { provide: ConfigService, useValue: configService },
        { provide: MailService, useValue: mailService },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('login', () => {
    const meta = { userAgent: 'jest', ipAddress: '203.0.113.7' };

    it('rejects a wrong password and issues no session', async () => {
      prisma.user.findFirst.mockResolvedValue(activeUser());

      await expect(
        service.login(
          { email: 'owner@example.com', password: 'wrong-password' } as LoginDto,
          meta,
        ),
      ).rejects.toThrow(UnauthorizedException);

      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
      expect(jwtService.sign).not.toHaveBeenCalled();
    });

    it('rejects an unknown email with the same message, so accounts cannot be enumerated', async () => {
      prisma.user.findFirst.mockResolvedValue(null);

      await expect(
        service.login(
          { email: 'nobody@example.com', password: correctPassword } as LoginDto,
          meta,
        ),
      ).rejects.toThrow('Incorrect email or password.');

      prisma.user.findFirst.mockResolvedValue(activeUser());
      await expect(
        service.login(
          { email: 'owner@example.com', password: 'wrong-password' } as LoginDto,
          meta,
        ),
      ).rejects.toThrow('Incorrect email or password.');
    });

    it('refuses a login whose business has been deactivated', async () => {
      const user = activeUser();
      user.tenant.deletedAt = new Date() as any;
      prisma.user.findFirst.mockResolvedValue(user);

      await expect(
        service.login(
          { email: 'owner@example.com', password: correctPassword } as LoginDto,
          meta,
        ),
      ).rejects.toThrow('This account has been deactivated.');

      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('only looks for an active, non-deleted user', async () => {
      prisma.user.findFirst.mockResolvedValue(null);

      await expect(
        service.login(
          { email: 'owner@example.com', password: correctPassword } as LoginDto,
          meta,
        ),
      ).rejects.toThrow(UnauthorizedException);

      expect(prisma.user.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            email: 'owner@example.com',
            isActive: true,
            deletedAt: null,
          },
        }),
      );
    });

    it('issues an access token carrying the user, tenant and role claims', async () => {
      prisma.user.findFirst.mockResolvedValue(activeUser());

      const result = await service.login(
        { email: 'owner@example.com', password: correctPassword } as LoginDto,
        meta,
      );

      expect(jwtService.sign).toHaveBeenCalledWith(
        {
          sub: 'user-1',
          tenantId: 'tenant-1',
          email: 'owner@example.com',
          role: 'ADMIN',
        },
        expect.objectContaining({ secret: 'test-access-secret' }),
      );
      expect(result.tokens.accessToken).toBe('signed-jwt');
      expect(typeof result.tokens.refreshToken).toBe('string');
      expect(result.user).toMatchObject({
        id: 'user-1',
        tenantId: 'tenant-1',
        email: 'owner@example.com',
        role: 'ADMIN',
      });
    });

    it('never returns the password hash to the caller', async () => {
      prisma.user.findFirst.mockResolvedValue(activeUser());

      const result = await service.login(
        { email: 'owner@example.com', password: correctPassword } as LoginDto,
        meta,
      );

      expect(JSON.stringify(result)).not.toContain(passwordHash);
      expect(result.user).not.toHaveProperty('passwordHash');
    });

    it('stores only a hash of the refresh token, with the session metadata', async () => {
      prisma.user.findFirst.mockResolvedValue(activeUser());

      const result = await service.login(
        { email: 'owner@example.com', password: correctPassword } as LoginDto,
        meta,
      );

      const stored = prisma.refreshToken.create.mock.calls[0][0].data;
      expect(stored.tokenHash).toBe(sha256(result.tokens.refreshToken));
      expect(stored.tokenHash).not.toBe(result.tokens.refreshToken);
      expect(stored).toMatchObject({
        userId: 'user-1',
        tenantId: 'tenant-1',
        userAgent: 'jest',
        ipAddress: '203.0.113.7',
      });
      expect(stored.expiresAt.getTime()).toBeGreaterThan(Date.now());
    });
  });

  describe('refreshTokens', () => {
    const meta = { userAgent: 'jest', ipAddress: '203.0.113.7' };

    it('rejects a token that is unknown, revoked or expired', async () => {
      prisma.refreshToken.findFirst.mockResolvedValue(null);

      await expect(service.refreshTokens('bogus', meta)).rejects.toThrow(
        UnauthorizedException,
      );
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('looks the token up by hash, and only unrevoked unexpired rows', async () => {
      prisma.refreshToken.findFirst.mockResolvedValue(null);

      await expect(service.refreshTokens('plain-token', meta)).rejects.toThrow(
        UnauthorizedException,
      );

      const where = prisma.refreshToken.findFirst.mock.calls[0][0].where;
      expect(where.tokenHash).toBe(sha256('plain-token'));
      expect(where.isRevoked).toBe(false);
      expect(where.expiresAt.gt).toBeInstanceOf(Date);
    });

    it('rotates the token: the presented one is revoked and a new one issued', async () => {
      prisma.refreshToken.findFirst.mockResolvedValue({
        id: 'rt-1',
        user: activeUser(),
      });

      const tokens = await service.refreshTokens('plain-token', meta);

      expect(prisma.refreshToken.update).toHaveBeenCalledWith({
        where: { id: 'rt-1' },
        data: { isRevoked: true },
      });
      expect(tokens.accessToken).toBe('signed-jwt');
      expect(tokens.refreshToken).not.toBe('plain-token');
      expect(prisma.refreshToken.create).toHaveBeenCalledTimes(1);
    });

    it('refuses to refresh for a deactivated account', async () => {
      prisma.refreshToken.findFirst.mockResolvedValue({
        id: 'rt-1',
        user: { ...activeUser(), isActive: false },
      });

      await expect(service.refreshTokens('plain-token', meta)).rejects.toThrow(
        'Account is currently inactive.',
      );
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });
  });

  describe('logout', () => {
    it('revokes only the presented token, matched by hash, for that user', async () => {
      await service.logout('user-1', 'plain-token');

      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', tokenHash: sha256('plain-token') },
        data: { isRevoked: true },
      });
    });

    it('logoutAll revokes every live session of that user only', async () => {
      await service.logoutAll('user-1');

      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', isRevoked: false },
        data: { isRevoked: true },
      });
    });
  });

  describe('verifyEmailOtp', () => {
    const liveOtp = (overrides: Record<string, unknown> = {}) => ({
      id: 'otp-1',
      email: 'owner@example.com',
      codeHash: sha256('123456'),
      attempts: 0,
      consumedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
      ...overrides,
    });

    it('rejects a wrong code, counts the attempt, and issues no token', async () => {
      prisma.emailOtp.findFirst.mockResolvedValue(liveOtp());

      await expect(
        service.verifyEmailOtp('owner@example.com', '000000'),
      ).rejects.toThrow('Incorrect code. Please try again.');

      expect(prisma.emailOtp.update).toHaveBeenCalledWith({
        where: { id: 'otp-1' },
        data: { attempts: { increment: 1 } },
      });
      expect(jwtService.sign).not.toHaveBeenCalled();
    });

    it('rejects an expired code', async () => {
      prisma.emailOtp.findFirst.mockResolvedValue(
        liveOtp({ expiresAt: new Date(Date.now() - 1000) }),
      );

      await expect(
        service.verifyEmailOtp('owner@example.com', '123456'),
      ).rejects.toThrow(BadRequestException);
      expect(jwtService.sign).not.toHaveBeenCalled();
    });

    it('burns the code after too many wrong guesses', async () => {
      prisma.emailOtp.findFirst.mockResolvedValue(liveOtp({ attempts: 5 }));

      await expect(
        service.verifyEmailOtp('owner@example.com', '123456'),
      ).rejects.toThrow('Too many incorrect attempts. Please request a new code.');

      expect(prisma.emailOtp.update).toHaveBeenCalledWith({
        where: { id: 'otp-1' },
        data: { consumedAt: expect.any(Date) },
      });
      expect(jwtService.sign).not.toHaveBeenCalled();
    });

    it('consumes the code and returns a scoped verification token on success', async () => {
      prisma.emailOtp.findFirst.mockResolvedValue(liveOtp());

      const result = await service.verifyEmailOtp('  Owner@Example.com ', '123456');

      expect(prisma.emailOtp.update).toHaveBeenCalledWith({
        where: { id: 'otp-1' },
        data: { consumedAt: expect.any(Date) },
      });
      expect(jwtService.sign).toHaveBeenCalledWith(
        { email: 'owner@example.com', purpose: 'email_verify' },
        expect.objectContaining({ secret: 'test-access-secret' }),
      );
      expect(result).toEqual({
        verified: true,
        emailVerificationToken: 'signed-jwt',
      });
    });

    it('stores codes hashed, so the mailed code is not readable from the row', async () => {
      prisma.emailOtp.findFirst.mockResolvedValue(null);
      prisma.user.findFirst.mockResolvedValue(null);

      await service.sendEmailOtp('Owner@Example.com');

      const created = prisma.emailOtp.create.mock.calls[0][0].data;
      expect(created.email).toBe('owner@example.com');
      expect(created.codeHash).toMatch(/^[a-f0-9]{64}$/);

      const mailed = mailService.send.mock.calls[0][0];
      const code = mailed.text.match(/\b(\d{6})\b/)[1];
      expect(created.codeHash).toBe(sha256(code));
      expect(mailed.to).toBe('owner@example.com');
    });
  });

  describe('register', () => {
    it('refuses to create a second account on a live email', async () => {
      prisma.user.findFirst.mockResolvedValue({ id: 'user-1' });

      await expect(
        service.register(
          {
            email: 'owner@example.com',
            password: correctPassword,
            businessName: 'Acme',
            ownerName: 'Owner',
          } as any,
          {},
        ),
      ).rejects.toThrow(/already exists/);

      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('blocks signup when the email was never verified by OTP', async () => {
      prisma.user.findFirst.mockResolvedValue(null);

      await expect(
        service.register(
          {
            email: 'owner@example.com',
            password: correctPassword,
            businessName: 'Acme',
            ownerName: 'Owner',
          } as any,
          {},
        ),
      ).rejects.toThrow('Please verify your email address first.');

      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('blocks signup when the verification token belongs to a different email', async () => {
      prisma.user.findFirst.mockResolvedValue(null);
      jwtService.verify.mockReturnValue({
        email: 'someone-else@example.com',
        purpose: 'email_verify',
      });

      await expect(
        service.register(
          {
            email: 'owner@example.com',
            password: correctPassword,
            businessName: 'Acme',
            ownerName: 'Owner',
            emailVerificationToken: 'token',
          } as any,
          {},
        ),
      ).rejects.toThrow(/does not match this email address/);

      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('password reset links', () => {
    it('refuses a link that has already been used', async () => {
      prisma.passwordResetToken.findUnique.mockResolvedValue({
        id: 'prt-1',
        usedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
        user: activeUser(),
      });

      await expect(service.getPasswordResetTarget('tok')).rejects.toThrow(
        'This password link is no longer valid. Please ask for a new one.',
      );
    });

    it('refuses an expired link, and looks it up by hash', async () => {
      prisma.passwordResetToken.findUnique.mockResolvedValue({
        id: 'prt-1',
        usedAt: null,
        expiresAt: new Date(Date.now() - 1000),
        user: activeUser(),
      });

      await expect(service.getPasswordResetTarget('tok')).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.passwordResetToken.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { tokenHash: sha256('tok') } }),
      );
    });

    it('stores only the hash of a freshly minted link and kills older ones', async () => {
      prisma.user.findFirst.mockResolvedValue({
        id: 'user-1',
        name: 'Owner',
        email: 'owner@example.com',
        tenant: { name: 'Acme', deletedAt: null },
      });

      const result = await service.createPasswordResetToken('user-1', 'admin-1');

      expect(prisma.passwordResetToken.updateMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', usedAt: null },
        data: { usedAt: expect.any(Date) },
      });
      const created = prisma.passwordResetToken.create.mock.calls[0][0].data;
      expect(created.tokenHash).toBe(sha256(result.token));
      expect(created.tokenHash).not.toBe(result.token);
      expect(result.expiresAt.getTime()).toBeGreaterThan(Date.now());
    });
  });
});
