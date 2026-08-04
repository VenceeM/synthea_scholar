import {
  ArrayNotEmpty,
  IsIn,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { API_KEY_SCOPES } from '../api-key-scopes';

export class CreateApiKeyDto {
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  name: string;

  @ArrayNotEmpty()
  @IsIn(API_KEY_SCOPES, { each: true })
  scopes: string[];
}
