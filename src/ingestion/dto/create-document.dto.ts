import { Transform } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsOptional, IsString, IsUrl, MaxLength } from 'class-validator';
import { MAX_ITEMS_PER_BATCH } from '../../common/file-upload/file-upload.constants';

// A single url form field arrives as a bare string; only repeated fields arrive as an array --
// normalize both so validation always sees an array.
function toArray(value: unknown): unknown[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

export class CreateDocumentDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  title?: string;

  @IsOptional()
  @Transform(({ value }) => toArray(value))
  @IsArray()
  @ArrayMaxSize(MAX_ITEMS_PER_BATCH)
  @IsUrl({ require_protocol: true }, { each: true })
  urls?: string[];
}
