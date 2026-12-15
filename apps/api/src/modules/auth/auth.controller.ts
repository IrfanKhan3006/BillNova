import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  HttpCode,
  HttpStatus,
  UseGuards,
  Req,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { Request } from 'express';
import { AuthService } from './auth.service';
import { RegisterDto } from './dto/register.dto';
import { SendEmailOtpDto } from './dto/send-email-otp.dto';
import { VerifyEmailOtpDto } from './dto/verify-email-otp.dto';
import { CompletePasswordResetDto } from './dto/complete-password-reset.dto';
import { CreateBusinessDto } from './dto/create-business.dto';
import { LoginDto } from './dto/login.dto';
import { RefreshDto } from './dto/refresh.dto';
import { JwtAuthGuard, Public } from './guards/jwt-auth.guard';
import { CurrentUser } from './decorators/current-user.decorator';

@ApiTags('Auth')
@Controller('auth')
@UseGuards(JwtAuthGuard)
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Public()
  @Post('send-email-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Email a 6-digit signup verification code' })
  async sendEmailOtp(@Body() dto: SendEmailOtpDto) {
    return this.authService.sendEmailOtp(dto.email);
  }

  @Public()
  @Post('verify-email-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Confirm the signup code and get a register token' })
  async verifyEmailOtp(@Body() dto: VerifyEmailOtpDto) {
    return this.authService.verifyEmailOtp(dto.email, dto.code);
  }

  @Public()
  @Get('password-reset/:token')
  @ApiOperation({ summary: 'Whose account a reset link belongs to' })
  async getPasswordReset(@Param('token') token: string) {
    return this.authService.getPasswordResetTarget(token);
  }

  @Public()
  @Post('password-reset')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Set a new password from a reset link and log in' })
  async completePasswordReset(
    @Body() dto: CompletePasswordResetDto,
    @Req() req: any,
  ) {
    return this.authService.completePasswordReset(dto.token, dto.password, {
      userAgent: req.headers['user-agent'],
      ipAddress: req.ip,
    });
  }

  @Public()
  @Post('register')
  @ApiOperation({ summary: 'Create a new business account' })
  async register(@Body() dto: RegisterDto, @Req() req: any) {
    return this.authService.register(dto, {
      userAgent: req.headers['user-agent'],
      ipAddress: req.ip,
    });
  }

  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Authenticate user and login' })
  async login(@Body() dto: LoginDto, @Req() req: any) {
    return this.authService.login(dto, {
      userAgent: req.headers['user-agent'],
      ipAddress: req.ip,
    });
  }

  @Public()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Refresh authentication access token' })
  async refresh(@Body() dto: RefreshDto, @Req() req: any) {
    return this.authService.refreshTokens(dto.refreshToken, {
      userAgent: req.headers['user-agent'],
      ipAddress: req.ip,
    });
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Sign out from this device' })
  async logout(@CurrentUser() user: any, @Body() dto: RefreshDto) {
    await this.authService.logout(user.id, dto.refreshToken);
    return { message: 'Signed out.' };
  }

  @Post('logout-all')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Sign out from all active devices' })
  async logoutAll(@CurrentUser() user: any) {
    await this.authService.logoutAll(user.id);
    return { message: 'Signed out of every device.' };
  }

  @Get('me')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Retrieve current user profile' })
  async getMe(@CurrentUser() user: any) {
    // The business from the session, not from the user row: after switching
    // to a second firm these differ, and this endpoint is what the whole web
    // app renders its header, plan and feature flags from.
    return this.authService.getMe(user.id, user.tenantId);
  }

  // ─── Businesses this login can act for (roadmap Phase 4) ────────────────

  @Get('businesses')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'The businesses this login can act for' })
  async businesses(@CurrentUser() user: any) {
    return this.authService.businesses(user.id);
  }

  @Post('businesses')
  @HttpCode(HttpStatus.CREATED)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Add another business to this login. Does not switch to it',
  })
  async createBusiness(
    @CurrentUser() user: any,
    @Body() dto: CreateBusinessDto,
  ) {
    // The role of the business they are signed into, from the membership —
    // see the check in the service for why the hidden button is not the rule.
    return this.authService.createBusiness(user.id, dto, user.role);
  }

  @Post('businesses/:tenantId/switch')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Issue a session for another of this login businesses',
  })
  async switchBusiness(
    @CurrentUser() user: any,
    @Param('tenantId') tenantId: string,
    @Req() req: any,
  ) {
    return this.authService.switchBusiness(user.id, tenantId, {
      userAgent: req.headers?.['user-agent'],
      ipAddress: req.ip,
    });
  }

  @Post('businesses/:tenantId/default')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Where this login lands at sign-in' })
  async setDefaultBusiness(
    @CurrentUser() user: any,
    @Param('tenantId') tenantId: string,
  ) {
    return this.authService.setDefaultBusiness(user.id, tenantId);
  }
}
