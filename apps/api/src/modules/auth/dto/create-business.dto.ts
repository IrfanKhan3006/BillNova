import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

/**
 * Adding a second business to an existing login (roadmap Phase 4).
 *
 * Deliberately thin. A business gets its GSTIN, address, state code and bank
 * details from Business Settings, exactly as the first one does — asking for
 * them here would mean two places that create a tenant and two sets of
 * validation to keep in step.
 */
export class CreateBusinessDto {
  @ApiProperty({ example: 'Bill Craft Services LLP' })
  @IsString()
  @MinLength(2, { message: 'A business name needs at least two characters.' })
  @MaxLength(120)
  businessName: string;

  @ApiPropertyOptional({ example: '9876543210' })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  phone?: string;
}
