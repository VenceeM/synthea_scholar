import { IsIn, IsOptional, IsString } from 'class-validator';

const STATUSES = ['missing', 'in_progress', 'resolved'] as const;
const SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;

export class UpdateKnowledgeGapDto {
  @IsOptional()
  @IsIn(STATUSES)
  status?: (typeof STATUSES)[number];

  @IsOptional()
  @IsIn(SEVERITIES)
  severity?: (typeof SEVERITIES)[number];

  @IsOptional()
  @IsString()
  assignedOwner?: string;
}
