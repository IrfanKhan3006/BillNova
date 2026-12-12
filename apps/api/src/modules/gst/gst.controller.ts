import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Gstr1Service } from './gstr1.service';
import { ReconciliationService } from './reconciliation.service';
import { RegistersService } from './registers.service';

/**
 * GST registers (roadmap Phase 2, workstream 1).
 *
 * ADMIN-only, like every money report, but deliberately **not** gated on
 * `accountingEnabled`: these read the tenant's own documents and group them by
 * a rate the tenant entered. There is no chart of accounts and no accounting
 * judgement in them, so the R6 exposure that gates the Phase 1 statements does
 * not apply.
 */
@ApiTags('GST')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
@Controller('gst')
export class GstController {
  constructor(
    private readonly registers: RegistersService,
    private readonly gstr1: Gstr1Service,
    private readonly reconciliation: ReconciliationService,
  ) {}

  @Get('registers/outward')
  @ApiOperation({
    summary: 'Outward supplies by rate slab, with the HSN summary',
  })
  async outward(
    @CurrentUser() user: { tenantId: string },
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const period = resolvePeriod(from, to);
    return this.registers.outward(user.tenantId, period.from, period.to);
  }

  @Get('registers/inward')
  @ApiOperation({ summary: 'Inward supplies by rate slab, for the ITC side' })
  async inward(
    @CurrentUser() user: { tenantId: string },
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const period = resolvePeriod(from, to);
    return this.registers.inward(user.tenantId, period.from, period.to);
  }
  @Get('gstr1')
  @ApiOperation({
    summary: 'GSTR-1 for the period, with the documents it had to exclude',
  })
  async gstr1Return(
    @CurrentUser() user: { tenantId: string },
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const period = resolvePeriod(from, to);
    return this.gstr1.build(user.tenantId, period.from, period.to);
  }

  @Get('gstr3b')
  @ApiOperation({
    summary: 'GSTR-3B for the period, built from the same GSTR-1',
  })
  async gstr3bReturn(
    @CurrentUser() user: { tenantId: string },
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const period = resolvePeriod(from, to);
    return this.gstr1.gstr3b(user.tenantId, period.from, period.to);
  }

  @Post('gstr2b/reconcile')
  @ApiOperation({
    summary: 'Reconcile a GSTR-2B download against the purchase bills',
  })
  async reconcile2b(
    @CurrentUser() user: { tenantId: string },
    @Body() body: { from?: string; to?: string; data?: unknown },
  ) {
    const period = resolvePeriod(body?.from, body?.to);
    return this.reconciliation.reconcile(
      user.tenantId,
      period.from,
      period.to,
      body?.data,
    );
  }

  @Get('gstr1/json')
  @ApiOperation({
    summary: "GSTR-1 as the portal's offline utility expects it",
  })
  async gstr1Json(
    @CurrentUser() user: { tenantId: string },
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    const period = resolvePeriod(from, to);
    return this.gstr1.portalJson(user.tenantId, period.from, period.to);
  }
}

/**
 * The period, defaulting to the current month.
 *
 * GST is filed monthly, so a month is the only default that is ever right. The
 * `to` date is pushed to the end of its day: a register asked for "the 31st"
 * that silently excluded the 31st's sales would be wrong in the direction
 * nobody checks.
 */
function resolvePeriod(from?: string, to?: string): { from: Date; to: Date } {
  const now = new Date();

  const start = from
    ? new Date(from)
    : new Date(now.getFullYear(), now.getMonth(), 1);

  const end = to
    ? new Date(to)
    : new Date(now.getFullYear(), now.getMonth() + 1, 0);

  end.setHours(23, 59, 59, 999);

  return { from: start, to: end };
}
