import { IsIn, IsOptional, IsString } from 'class-validator';

const STATUSES = ['open', 'under_review', 'resolved', 'ignored'] as const;
const SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;

export class ListContradictionsQueryDto {
  @IsOptional()
  @IsIn(STATUSES)
  status?: (typeof STATUSES)[number] = 'open';

  @IsOptional()
  @IsIn(SEVERITIES)
  severity?: (typeof SEVERITIES)[number];

  @IsOptional()
  @IsString()
  assignedOwner?: string;

  @IsOptional()
  @IsString()
  search?: string;
}
