const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]); // docx is a zip container

/**
 * Checks the file's actual byte signature against its declared MIME type —
 * never trust a client-supplied Content-Type/extension alone.
 */
export function sniffFileType(
  buffer: Buffer,
  declaredMimeType: string,
): boolean {
  switch (declaredMimeType) {
    case 'application/pdf':
      return buffer.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC);
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      return buffer.subarray(0, ZIP_MAGIC.length).equals(ZIP_MAGIC);
    case 'text/plain':
      // no reliable magic bytes for plain text; MIME + size checks are the only signal
      return true;
    default:
      return false;
  }
}
