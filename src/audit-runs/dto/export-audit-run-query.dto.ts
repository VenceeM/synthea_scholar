import { IsIn, IsOptional } from 'class-validator';

const FORMATS = ['executive', 'technical', 'compliance'] as const;

export class ExportAuditRunQueryDto {
  @IsOptional()
  @IsIn(FORMATS)
  format?: (typeof FORMATS)[number];
}
