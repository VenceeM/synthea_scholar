import {
  ArrayNotEmpty,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
} from 'class-validator';

const SCOPES = ['all', 'documents'] as const;
const TYPES = ['contradictions', 'gaps', 'outdated'] as const;

export class CreateAuditRunDto {
  @IsIn(SCOPES)
  scope: (typeof SCOPES)[number];

  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  documentIds?: string[];

  @IsOptional()
  @IsArray()
  @IsIn(TYPES, { each: true })
  types?: (typeof TYPES)[number][];
}
