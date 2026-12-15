import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import {
  IsString,
  IsOptional,
  IsNumber,
  IsBoolean,
  IsIn,
} from 'class-validator';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ProductsService } from './products.service';

class CreateCategoryDto {
  @IsString()
  name: string;

  @IsOptional()
  @IsString()
  description?: string;
}

class CreateProductDto {
  @IsString()
  name: string;

  @IsOptional()
  @IsString()
  categoryId?: string;

  @IsOptional()
  @IsString()
  sku?: string;

  @IsOptional()
  @IsString()
  barcode?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsNumber()
  salesPrice?: number;

  @IsOptional()
  @IsNumber()
  purchasePrice?: number;

  @IsOptional()
  @IsNumber()
  taxRate?: number;

  @IsOptional()
  @IsString()
  unit?: string;

  @IsOptional()
  @IsNumber()
  stock?: number;

  @IsOptional()
  @IsString()
  hsnCode?: string;

  @IsOptional()
  @IsBoolean()
  isService?: boolean;

  // ─── Inventory tracking (roadmap Phase 3) ─────────────────────────────────
  // How closely this product's units are followed, and when to reorder.
  // Per product, because one counter sells medicines that have a batch and an
  // expiry alongside chargers that have neither.
  @IsOptional()
  @IsIn(['NONE', 'BATCH', 'SERIAL'])
  trackingMode?: string;

  @IsOptional()
  @IsBoolean()
  tracksExpiry?: boolean;

  @IsOptional()
  @IsNumber()
  reorderLevel?: number;

  @IsOptional()
  @IsNumber()
  reorderQuantity?: number;
}

class UpdateProductDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  categoryId?: string;

  @IsOptional()
  @IsString()
  sku?: string;

  @IsOptional()
  @IsString()
  barcode?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsNumber()
  salesPrice?: number;

  @IsOptional()
  @IsNumber()
  purchasePrice?: number;

  @IsOptional()
  @IsNumber()
  taxRate?: number;

  @IsOptional()
  @IsString()
  unit?: string;

  @IsOptional()
  @IsNumber()
  stock?: number;

  @IsOptional()
  @IsString()
  hsnCode?: string;

  @IsOptional()
  @IsBoolean()
  isService?: boolean;

  // ─── Inventory tracking (roadmap Phase 3) ─────────────────────────────────
  // How closely this product's units are followed, and when to reorder.
  // Per product, because one counter sells medicines that have a batch and an
  // expiry alongside chargers that have neither.
  @IsOptional()
  @IsIn(['NONE', 'BATCH', 'SERIAL'])
  trackingMode?: string;

  @IsOptional()
  @IsBoolean()
  tracksExpiry?: boolean;

  @IsOptional()
  @IsNumber()
  reorderLevel?: number;

  @IsOptional()
  @IsNumber()
  reorderQuantity?: number;
}

@ApiTags('Products')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('products')
export class ProductsController {
  constructor(private readonly productsService: ProductsService) {}

  // ─── Categories ────────────────────────────────────────────────────────────
  @Get('categories')
  @ApiOperation({ summary: 'List every product category' })
  async listCategories(@CurrentUser() user: any) {
    return this.productsService.listCategories(user.tenantId);
  }

  @Roles(Role.ADMIN)
  @Post('categories')
  @ApiOperation({ summary: 'Create a new category' })
  async createCategory(
    @CurrentUser() user: any,
    @Body() dto: CreateCategoryDto,
  ) {
    return this.productsService.createCategory(user.tenantId, dto);
  }

  @Roles(Role.ADMIN)
  @Patch('categories/:id')
  @ApiOperation({ summary: 'Update category details' })
  async updateCategory(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: CreateCategoryDto,
  ) {
    return this.productsService.updateCategory(user.tenantId, id, dto);
  }

  @Roles(Role.ADMIN)
  @Delete('categories/:id')
  @ApiOperation({ summary: 'Delete a category' })
  async removeCategory(@CurrentUser() user: any, @Param('id') id: string) {
    return this.productsService.removeCategory(user.tenantId, id);
  }

  // ─── Products ─────────────────────────────────────────────────────────────
  @Get()
  @ApiOperation({ summary: 'List every product' })
  async list(
    @CurrentUser() user: any,
    @Query('search') search?: string,
    @Query('categoryId') categoryId?: string,
  ) {
    return this.productsService.list(user.tenantId, search, categoryId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a single product' })
  async findOne(@CurrentUser() user: any, @Param('id') id: string) {
    return this.productsService.findOne(user.tenantId, id);
  }

  @Post()
  @ApiOperation({ summary: 'Create a new product' })
  async create(@CurrentUser() user: any, @Body() dto: CreateProductDto) {
    return this.productsService.create(user.tenantId, dto);
  }

  @Roles(Role.ADMIN)
  @Patch(':id')
  @ApiOperation({ summary: 'Update product details' })
  async update(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: UpdateProductDto,
  ) {
    return this.productsService.update(user.tenantId, id, dto);
  }

  @Roles(Role.ADMIN)
  @Delete(':id')
  @ApiOperation({ summary: 'Delete a product' })
  async remove(@CurrentUser() user: any, @Param('id') id: string) {
    return this.productsService.remove(user.tenantId, id);
  }
}
