import { ArrayMaxSize, IsArray, IsOptional, IsString } from 'class-validator';

const MAX_LIST_SIZE = 100; // generous cap against accidental/abusive huge payloads, not a real product limit

export class UpdateOrgListsDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_LIST_SIZE)
  @IsString({ each: true })
  departments?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_LIST_SIZE)
  @IsString({ each: true })
  teams?: string[];
}
