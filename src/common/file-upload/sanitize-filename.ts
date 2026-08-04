import { basename, extname } from 'path';

const UNSAFE_CHARS = /[^a-zA-Z0-9._-]/g;

/** Strips path components and restricts to a safe charset — never trust a client-supplied filename directly. */
export function sanitizeFilename(originalName: string): string {
  const cleanedBase = basename(originalName.replace(/\\/g, '/'));
  const ext = extname(cleanedBase);
  const nameWithoutExt = cleanedBase.slice(0, cleanedBase.length - ext.length);

  const safeName =
    nameWithoutExt.replace(UNSAFE_CHARS, '_').slice(0, 100) || 'file';
  const safeExt = ext.replace(UNSAFE_CHARS, '').slice(0, 10);

  return `${safeName}${safeExt}`;
}
