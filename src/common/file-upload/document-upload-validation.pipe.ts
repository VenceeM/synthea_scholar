import {
  BadRequestException,
  Injectable,
  PayloadTooLargeException,
  PipeTransform,
} from '@nestjs/common';
import {
  ALLOWED_UPLOAD_MIME_TYPES,
  MAX_UPLOAD_SIZE_BYTES,
} from './file-upload.constants';
import { sanitizeFilename } from './sanitize-filename';
import { sniffFileType } from './sniff-file-type';

/**
 * Validates an uploaded document before it reaches ingestion (Phase 3): max size,
 * MIME allow-list (pdf/docx/txt), and a magic-byte check against the declared type.
 * Assumes multer memoryStorage (needs file.buffer) — built now per the plan doc,
 * not wired to any route until the Phase 3 ingestion endpoint exists.
 */
@Injectable()
export class DocumentUploadValidationPipe implements PipeTransform<
  Express.Multer.File,
  Express.Multer.File
> {
  transform(file: Express.Multer.File): Express.Multer.File {
    if (!file) {
      throw new BadRequestException('No file uploaded');
    }

    if (file.size > MAX_UPLOAD_SIZE_BYTES) {
      throw new PayloadTooLargeException(
        `File exceeds maximum allowed size of ${MAX_UPLOAD_SIZE_BYTES} bytes`,
      );
    }

    if (
      !(ALLOWED_UPLOAD_MIME_TYPES as readonly string[]).includes(file.mimetype)
    ) {
      throw new BadRequestException(`Unsupported file type: ${file.mimetype}`);
    }

    if (!sniffFileType(file.buffer, file.mimetype)) {
      throw new BadRequestException(
        'File contents do not match the declared file type',
      );
    }

    file.originalname = sanitizeFilename(file.originalname);
    return file;
  }
}
