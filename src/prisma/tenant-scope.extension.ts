import { Prisma } from '@prisma/client';

// Phase 9: models with their own organizationId column. Chunk/Claim/ConceptClaim are
// deliberately excluded -- they inherit tenancy through Document/Concept, so this
// extension can't (and shouldn't) validate them; callers must scope those by hand via
// their parent relation. Raw SQL ($queryRaw/$queryRawUnsafe) is also invisible to this
// extension entirely -- it must be scoped manually at each call site.
const TENANT_SCOPED_MODELS = new Set([
  'User',
  'Document',
  'Concept',
  'Relationship',
  'Contradiction',
  'Synthesis',
  'ApiKey',
  'Task',
  'AuditRun',
  'KnowledgeGap',
  'QueryConversation',
]);

const FILTERED_OPS = new Set([
  'findMany',
  'findFirst',
  'findFirstOrThrow',
  'findUnique',
  'findUniqueOrThrow',
  'update',
  'updateMany',
  'delete',
  'deleteMany',
  'count',
  'aggregate',
  'groupBy',
]);

function hasOrgFilter(where: unknown): boolean {
  if (!where || typeof where !== 'object') return false;
  const w = where as Record<string, unknown>;
  if ('organizationId' in w) return true;
  // Composite unique lookups (e.g. `@@unique([organizationId, name])`) are keyed by Prisma
  // as `organizationId_name`, nesting the actual filter one level down -- e.g.
  // `where: { organizationId_name: { organizationId, name } }`. Without this, such a query
  // is correctly scoped but the top-level check above misses it and throws a false positive.
  for (const [key, value] of Object.entries(w)) {
    if (
      key.split('_').includes('organizationId') &&
      value &&
      typeof value === 'object' &&
      'organizationId' in (value as Record<string, unknown>)
    ) {
      return true;
    }
  }
  return (['AND', 'OR', 'NOT'] as const).some((key) => {
    const clause = w[key];
    if (Array.isArray(clause)) return clause.some(hasOrgFilter);
    if (clause && typeof clause === 'object') return hasOrgFilter(clause);
    return false;
  });
}

/**
 * Throws if a query against a tenant-scoped model omits organizationId from its
 * where/data -- catches "developer forgot the filter" as a hard error for every query
 * routed through Prisma's query builder. Does NOT cover $queryRaw/$queryRawUnsafe or
 * models that inherit tenancy via a relation (see TENANT_SCOPED_MODELS comment above).
 */
export const tenantScopeExtension = Prisma.defineExtension((client) =>
  client.$extends({
    name: 'tenant-scope-guard',
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          if (TENANT_SCOPED_MODELS.has(model)) {
            if (FILTERED_OPS.has(operation)) {
              const where = (args as { where?: unknown }).where;
              if (!hasOrgFilter(where)) {
                throw new Error(
                  `Refusing unscoped ${model}.${operation}() -- missing organizationId in where clause`,
                );
              }
            }
            if (operation === 'create') {
              const data = (args as { data?: Record<string, unknown> }).data;
              if (!data || !('organizationId' in data)) {
                throw new Error(
                  `Refusing unscoped ${model}.create() -- missing organizationId in data`,
                );
              }
            }
            if (operation === 'createMany') {
              const data = (args as { data?: unknown }).data;
              const rows = Array.isArray(data) ? data : [data];
              if (
                rows.some(
                  (row) =>
                    !row ||
                    typeof row !== 'object' ||
                    !('organizationId' in row),
                )
              ) {
                throw new Error(
                  `Refusing unscoped ${model}.createMany() -- missing organizationId in one or more rows`,
                );
              }
            }
          }
          return query(args);
        },
      },
    },
  }),
);
