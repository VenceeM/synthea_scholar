import { IsOptional, IsString, MaxLength } from 'class-validator';

export class UpdateDocumentCollectionDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  collection?: string;
}
