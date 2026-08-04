/**
 * Combines a unique id with an organizationId filter for use in findUnique()'s `where` --
 * Prisma allows extra non-unique scalar filters alongside a unique field. Returns null
 * (404) for a wrong-org id instead of leaking that the row exists in another organization.
 */
export function orgScopedId(
  id: string,
  organizationId: string,
): { id: string; organizationId: string } {
  return { id, organizationId };
}
