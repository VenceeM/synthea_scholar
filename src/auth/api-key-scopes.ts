// Allow-listed scope strings an org-owned ApiKey can be issued with (Phase 9).
export const API_KEY_SCOPES = [
  'documents:read',
  'documents:write',
  'query:read',
  'concepts:read',
  'contradictions:read',
  'synthesis:read',
] as const;

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];
