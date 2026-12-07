import { Test, TestingModule } from '@nestjs/testing';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { LoginDto } from './dto/login.dto';

describe('AuthController', () => {
  let controller: AuthController;
  let authService: {
    login: jest.Mock;
    refreshTokens: jest.Mock;
    logout: jest.Mock;
    logoutAll: jest.Mock;
    getMe: jest.Mock;
  };

  const req = {
    headers: { 'user-agent': 'jest-agent' },
    ip: '203.0.113.7',
  } as any;

  beforeEach(async () => {
    authService = {
      login: jest.fn().mockResolvedValue({ user: { id: 'u1' }, tokens: {} }),
      refreshTokens: jest.fn().mockResolvedValue({
        accessToken: 'a',
        refreshToken: 'r',
      }),
      logout: jest.fn().mockResolvedValue(undefined),
      logoutAll: jest.fn().mockResolvedValue(undefined),
      getMe: jest.fn().mockResolvedValue({ id: 'u1' }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [{ provide: AuthService, useValue: authService }],
    }).compile();

    controller = module.get<AuthController>(AuthController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('passes the device metadata through on login, so sessions are attributable', async () => {
    const dto = { email: 'a@b.com', password: 'secret' } as LoginDto;

    await controller.login(dto, req);

    expect(authService.login).toHaveBeenCalledWith(dto, {
      userAgent: 'jest-agent',
      ipAddress: '203.0.113.7',
    });
  });

  it('refreshes using the body token and returns the new token pair unchanged', async () => {
    const result = await controller.refresh({ refreshToken: 'rt' } as any, req);

    expect(authService.refreshTokens).toHaveBeenCalledWith('rt', {
      userAgent: 'jest-agent',
      ipAddress: '203.0.113.7',
    });
    expect(result).toEqual({ accessToken: 'a', refreshToken: 'r' });
  });

  it('logs out the authenticated user, never a user id taken from the body', async () => {
    await controller.logout(
      { id: 'real-user' },
      { refreshToken: 'rt', userId: 'attacker' } as any,
    );

    expect(authService.logout).toHaveBeenCalledWith('real-user', 'rt');
  });

  it('scopes logout-all and /me to the authenticated user', async () => {
    await controller.logoutAll({ id: 'real-user' });
    await controller.getMe({ id: 'real-user' });

    expect(authService.logoutAll).toHaveBeenCalledWith('real-user');
    expect(authService.getMe).toHaveBeenCalledWith('real-user');
  });
});
