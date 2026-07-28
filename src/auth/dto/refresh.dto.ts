import { IsOptional, IsString, MinLength } from 'class-validator';

export class RefreshDto {
  // Optional: browser clients rely on the httpOnly refreshToken cookie instead.
  @IsOptional()
  @IsString()
  @MinLength(1)
  refreshToken?: string;
}
