// Allow-listed scope strings an org-owned ApiKey can be issued with (Phase 9).
export const API_KEY_SCOPES = [
  'documents:read',
  'documents:write',
  'query:read',
  'concepts:read',
  'contradictions:read',
  'contradictions:write',
  'synthesis:read',
  'dashboard:read',
  'gaps:read',
  'gaps:write',
  'audit:read',
  'audit-runs:read',
  'audit-runs:write',
] as const;

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];
