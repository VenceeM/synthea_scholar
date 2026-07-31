import { IsIn, IsOptional, IsString } from 'class-validator';

const STATUSES = ['open', 'under_review', 'resolved', 'ignored'] as const;
const SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;

export class UpdateContradictionDto {
  @IsOptional()
  @IsIn(STATUSES)
  status?: (typeof STATUSES)[number];

  @IsOptional()
  @IsIn(SEVERITIES)
  severity?: (typeof SEVERITIES)[number];

  @IsOptional()
  @IsString()
  assignedOwner?: string;

  // Empty string clears the assignment -- same "explicit unassign" convention as assignedOwner.
  @IsOptional()
  @IsString()
  assignedUserId?: string;
}
