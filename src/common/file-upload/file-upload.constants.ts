export const MAX_UPLOAD_SIZE_BYTES = 25 * 1024 * 1024; // 25MB

// Caps a single POST /documents request to a sane batch size -- this endpoint triggers a
// billable LLM pipeline per item, and the request itself only counts once against the throttle.
export const MAX_ITEMS_PER_BATCH = 10;

export const ALLOWED_UPLOAD_MIME_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // .docx
  'text/plain',
] as const;

export type AllowedUploadMimeType = (typeof ALLOWED_UPLOAD_MIME_TYPES)[number];
