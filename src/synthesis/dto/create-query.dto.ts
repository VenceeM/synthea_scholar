import { IsString, MaxLength, MinLength } from 'class-validator';

export class CreateQueryDto {
  @IsString()
  @MinLength(3)
  @MaxLength(2000)
  question: string;
}
