// Allow-listed scope strings an org-owned ApiKey can be issued with (Phase 9).
//
// Deliberately does NOT include 'members:admin' / 'api-keys:admin' / 'organization:admin' --
// auth.controller.ts's member-management, API-key-management, and departments/teams-edit
// routes reference those exact scope strings via @Scopes(...), specifically so that no API
// key can ever be granted them (CreateApiKeyDto validates against this same array). Those
// routes are meant to be an owner-JWT-only surface, never delegable to a key: RolesGuard
// alone defers entirely to ScopesGuard for API-key callers, so without an unsatisfiable scope
// requirement, any API key could create a member, promote it to owner, and log in as a full
// owner, or mint itself a brand-new full-scope key. Do not add these three scopes here unless
// that self-escalation risk has been deliberately accepted and redesigned around.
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
