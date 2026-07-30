import { IsBoolean } from 'class-validator';

export class UpdateDocumentVisibilityDto {
  @IsBoolean()
  isPrivate: boolean;
}
