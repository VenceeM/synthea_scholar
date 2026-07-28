import { IsIn, IsOptional } from 'class-validator';

const STATUSES = ['open', 'resolved', 'explained'] as const;

export class ListContradictionsQueryDto {
  @IsOptional()
  @IsIn(STATUSES)
  status?: (typeof STATUSES)[number] = 'open';
}
