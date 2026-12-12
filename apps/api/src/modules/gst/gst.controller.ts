import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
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
  constructor(private readonly registers: RegistersService) {}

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
