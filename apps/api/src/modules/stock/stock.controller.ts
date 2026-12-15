import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import {
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
} from 'class-validator';

import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { StockDocumentsService } from './stock-documents.service';
import { StockClosingService } from './stock-closing.service';
import { StockReportsService } from './stock-reports.service';
import { StockService } from './stock.service';
import { WarehousesService } from './warehouses.service';

class CreateWarehouseDto {
  @IsString() name: string;
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsBoolean() isDefault?: boolean;
}

class UpdateWarehouseDto {
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() code?: string;
  @IsOptional() @IsString() address?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @IsBoolean() isDefault?: boolean;
}

class PostClosingStockDto {
  /** The period's last day. Defaults to today. */
  @IsOptional() @IsDateString() asOn?: string;

  @IsOptional()
  @IsIn(['FIFO', 'WEIGHTED_AVERAGE'])
  method?: 'FIFO' | 'WEIGHTED_AVERAGE';

  /**
   * The figure to post. Omitted, the stock ledger's own valuation is used.
   * Supplied and different, `countedReason` becomes mandatory -- the service
   * refuses an unexplained override.
   */
  @IsOptional() @IsNumber() amount?: number;

  @IsOptional() @IsString() countedReason?: string;
  @IsOptional() @IsString() narration?: string;
}

class StockDocumentDto {
  @IsOptional() @IsDateString() date?: string;
  @IsOptional() @IsString() fromWarehouseId?: string;
  @IsOptional() @IsString() toWarehouseId?: string;
  @IsOptional() @IsString() reason?: string;
  @IsOptional() @IsString() narration?: string;
  /** For an adjustment or a journal: which way the stock went. */
  @IsOptional() @IsIn(['IN', 'OUT']) direction?: string;
  @IsArray() items: any[];
}

/**
 * Stock: warehouses, transfers, adjustments, journals and the four reports
 * (roadmap Phase 3).
 *
 * ADMIN-only, like every other figure that can be read as money. Not gated on
 * `accountingEnabled`, because none of this touches the chart of accounts:
 * these are quantities of the tenant's own goods, derived from the tenant's
 * own documents. The R6 exposure that gates the Phase 1 statements does not
 * apply -- and will, the day stock starts posting to the P&L.
 */
@ApiTags('Stock')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
@Controller('stock')
export class StockController {
  constructor(
    private readonly stock: StockService,
    private readonly warehouses: WarehousesService,
    private readonly documents: StockDocumentsService,
    private readonly reports: StockReportsService,
    private readonly closing: StockClosingService,
  ) {}

  // ---- Reports ----------------------------------------------------------

  @Get('valuation')
  @ApiOperation({ summary: 'What the stock on hand is worth, at cost' })
  async valuation(
    @CurrentUser() user: { tenantId: string },
    @Query('method') method?: string,
    @Query('asOn') asOn?: string,
  ) {
    return this.reports.valuation(user.tenantId, {
      method: method === 'WEIGHTED_AVERAGE' ? 'WEIGHTED_AVERAGE' : 'FIFO',
      asOn,
    });
  }

  @Get('lots')
  @ApiOperation({ summary: 'Every batch still holding stock, soonest expiry first' })
  async lots(
    @CurrentUser() user: { tenantId: string },
    @Query('productId') productId?: string,
  ) {
    return this.reports.lots(user.tenantId, productId);
  }

  @Get('expiry')
  @ApiOperation({ summary: 'Stock by how close it is to expiring' })
  async expiry(
    @CurrentUser() user: { tenantId: string },
    @Query('asOn') asOn?: string,
  ) {
    return this.reports.expiry(user.tenantId, asOn);
  }

  @Get('ageing')
  @ApiOperation({
    summary: 'How long the stock on hand has been sitting, and what is stuck',
  })
  async ageing(
    @CurrentUser() user: { tenantId: string },
    @Query('asOn') asOn?: string,
    @Query('beyondDays') beyondDays?: string,
    @Query('bands') bands?: string,
  ) {
    return this.reports.ageing(user.tenantId, {
      asOn,
      ...(beyondDays && Number.isFinite(Number(beyondDays))
        ? { beyondDays: Number(beyondDays) }
        : {}),
      // Comma-separated, so a tenant that thinks in fortnights can ask for
      // fortnights without a new endpoint. Nonsense is dropped rather than
      // refused: an unreadable band list should give the default report, not
      // a 400 in the middle of a page of figures.
      ...(bands
        ? {
            bands: bands
              .split(',')
              .map((b) => Number(b.trim()))
              .filter((b) => Number.isFinite(b) && b > 0),
          }
        : {}),
    });
  }

  // ---- Closing stock (roadmap R9) ---------------------------------------

  @Get('closing/preview')
  @ApiOperation({
    summary: 'What a closing-stock entry would be. Posts nothing',
  })
  async closingPreview(
    @CurrentUser() user: { tenantId: string },
    @Query('asOn') asOn?: string,
    @Query('method') method?: string,
  ) {
    return this.closing.preview(user.tenantId, {
      asOn,
      method: method === 'WEIGHTED_AVERAGE' ? 'WEIGHTED_AVERAGE' : 'FIFO',
    });
  }

  @Get('closing')
  @ApiOperation({ summary: 'Closing-stock entries posted so far' })
  async closingList(@CurrentUser() user: { tenantId: string }) {
    return this.closing.list(user.tenantId);
  }

  @Post('closing')
  @ApiOperation({
    summary:
      'Post the period closing stock, and the opening entry that reverses it',
  })
  async postClosing(
    @CurrentUser() user: { tenantId: string; id?: string; userId?: string },
    @Body() body: PostClosingStockDto,
  ) {
    return this.closing.post(
      user.tenantId,
      user.id ?? user.userId ?? null,
      body ?? {},
    );
  }

  @Delete('closing/:id')
  @ApiOperation({ summary: 'Withdraw a closing, reversing both entries' })
  async removeClosing(
    @CurrentUser() user: { tenantId: string; id?: string; userId?: string },
    @Param('id') id: string,
  ) {
    return this.closing.remove(
      user.tenantId,
      id,
      user.id ?? user.userId ?? null,
    );
  }

  @Get('reorder')
  @ApiOperation({ summary: 'What needs reordering, counting what is on order' })
  async reorder(@CurrentUser() user: { tenantId: string }) {
    return this.reports.reorder(user.tenantId);
  }

  @Get('products/:productId/allocation')
  @ApiOperation({
    summary: 'Which lots an issue should come from. Suggests; reserves nothing',
  })
  async allocation(
    @CurrentUser() user: { tenantId: string },
    @Param('productId') productId: string,
    @Query('quantity') quantity: string,
    @Query('warehouseId') warehouseId?: string,
  ) {
    const result = await this.stock.suggestAllocation(
      user.tenantId,
      productId,
      quantity ?? 0,
      { warehouseId: warehouseId ?? undefined, asOn: new Date() },
    );

    return {
      allocations: result.allocations.map((a) => ({
        batchNumber: a.batchNumber,
        expiryDate: a.expiryDate,
        warehouseId: a.warehouseId,
        quantity: Number(a.quantity),
        rate: Number(a.rate),
      })),
      shortfall: Number(result.shortfall),
      note:
        'Nothing is reserved. A held suggestion would need releasing whenever ' +
        'a half-finished bill was abandoned, and abandoning one is the normal ' +
        'case.',
    };
  }

  // ---- Warehouses -------------------------------------------------------

  @Get('warehouses')
  @ApiOperation({ summary: 'Warehouses, with what each holds' })
  async listWarehouses(@CurrentUser() user: { tenantId: string }) {
    return this.warehouses.list(user.tenantId);
  }

  @Post('warehouses')
  @ApiOperation({ summary: 'Add a warehouse' })
  async createWarehouse(
    @CurrentUser() user: { tenantId: string },
    @Body() body: CreateWarehouseDto,
  ) {
    return this.warehouses.create(user.tenantId, body);
  }

  @Patch('warehouses/:id')
  @ApiOperation({ summary: 'Change a warehouse' })
  async updateWarehouse(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
    @Body() body: UpdateWarehouseDto,
  ) {
    return this.warehouses.update(user.tenantId, id, body);
  }

  @Delete('warehouses/:id')
  @ApiOperation({ summary: 'Switch one off. Refused while it holds stock' })
  async removeWarehouse(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
  ) {
    return this.warehouses.remove(user.tenantId, id);
  }

  // ---- Transfers, adjustments, journals ----------------------------------

  @Get('documents')
  @ApiOperation({ summary: 'Transfers, adjustments and stock journals' })
  async listDocuments(
    @CurrentUser() user: { tenantId: string },
    @Query('type') type?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.documents.list(user.tenantId, { type, from, to });
  }

  @Post('transfers')
  @ApiOperation({ summary: 'Move stock between two warehouses' })
  async transfer(
    @CurrentUser() user: { tenantId: string; id?: string },
    @Body() body: StockDocumentDto,
  ) {
    return this.documents.create(user.tenantId, 'TRANSFER', body, user.id);
  }

  @Post('adjustments')
  @ApiOperation({ summary: 'Correct the ledger against a physical count' })
  async adjust(
    @CurrentUser() user: { tenantId: string; id?: string },
    @Body() body: StockDocumentDto,
  ) {
    return this.documents.create(user.tenantId, 'ADJUSTMENT', body, user.id);
  }

  @Post('journals')
  @ApiOperation({ summary: 'Consumption, production, scrap or samples' })
  async journal(
    @CurrentUser() user: { tenantId: string; id?: string },
    @Body() body: StockDocumentDto,
  ) {
    return this.documents.create(user.tenantId, 'JOURNAL', body, user.id);
  }

  @Post('documents/:id/reverse')
  @ApiOperation({ summary: 'Undo one by appending its reverse' })
  async reverse(
    @CurrentUser() user: { tenantId: string },
    @Param('id') id: string,
  ) {
    return this.documents.reverse(user.tenantId, id);
  }
}
