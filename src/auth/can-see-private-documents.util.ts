import type { AuthenticatedUser } from './decorators/current-user.decorator';

// Deliberate policy: API-key callers are always treated as member-equivalent for privacy
// (role is '' for API keys -- see ApiKeyStrategy), regardless of their granted scopes.
// Privacy is a stricter boundary than role/scope here on purpose, not an accident of
// role === ''. If an owner ever needs an automation key that can see private documents,
// that should be a new dedicated scope (e.g. "documents:read-private"), not this default.
export function canSeePrivateDocuments(
  user: Pick<AuthenticatedUser, 'role'>,
): boolean {
  return user.role === 'owner';
}
