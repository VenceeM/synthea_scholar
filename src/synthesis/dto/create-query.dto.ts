import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class CreateQueryDto {
  @IsString()
  @MinLength(3)
  @MaxLength(2000)
  question: string;

  // Omitted for a new chat -- SynthesisService creates a fresh QueryConversation in that case.
  @IsOptional()
  @IsString()
  conversationId?: string;
}
