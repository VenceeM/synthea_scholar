import { IsIn, IsOptional, IsString } from 'class-validator';

const DISPLAY_STATUSES = [
  'pending',
  'processing',
  'indexed',
  'failed',
] as const;

export class ListDocumentsQueryDto {
  @IsOptional()
  @IsIn(DISPLAY_STATUSES)
  status?: (typeof DISPLAY_STATUSES)[number];

  @IsOptional()
  @IsString()
  collection?: string;
}
