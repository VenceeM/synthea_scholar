import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  IsUrl,
  MaxLength,
} from 'class-validator';
import { MAX_ITEMS_PER_BATCH } from '../../common/file-upload/file-upload.constants';

// A single url form field arrives as a bare string; only repeated fields arrive as an array --
// normalize both so validation always sees an array.
function toArray(value: unknown): unknown[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

// multipart/form-data has no native boolean type -- a checked/true value arrives as the
// literal string "true", not a JSON boolean. Coerce before @IsBoolean() validates it.
function toBoolean(value: unknown): unknown {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return value;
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

  // Applies uniformly to every document in the batch (unlike title, which is single-item-only).
  @IsOptional()
  @Transform(({ value }) => toBoolean(value))
  @IsBoolean()
  isPrivate?: boolean;

  // Free text, same convention as User.department/team -- applies uniformly to the batch.
  @IsOptional()
  @IsString()
  @MaxLength(100)
  collection?: string;
}
