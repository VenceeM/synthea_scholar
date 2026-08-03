# Synthea Scholar

AI knowledge synthesis engine: ingests documents, extracts claims, builds a concept graph, detects contradictions, and answers questions with cited, structured synthesis. Built as a product on top of the existing AI Automation Framework — reuse its Task/Execution/ToolCall/Log pattern, don't build a parallel job system.

Full phase-by-phase build plan: `docs/synthea-scholar-project-plan.md`. Read it before starting any phase. For a non-technical explanation of the product (no schema/build detail — safe to hand to an exec or business stakeholder), see `docs/business-overview.md`. For deploying off localhost (Render/Vercel/Upstash, prepared but not yet used — local dev intentionally stays on Ollama), see `docs/deployment.md`. Phases 1–9 (data model through multi-tenancy) are complete; the doc's later sections cover what's been built since (business-facing reporting/triage UX, member lifecycle, contradiction governance). Work through phases in order for anything new; don't start a phase's work until the prior one's "Done when" checklist passes.

## Stack
- API: NestJS (existing app, extend it — don't scaffold a new one)
- DB: PostgreSQL + Prisma + `pgvector` extension. **Multi-tenant since Phase 9 (shipped 2026-07-30)**: `Organization` is a hard row-level data boundary, enforced by a Prisma extension (`src/prisma/tenant-scope.extension.ts`) that throws if a query on a tenant-scoped model omits `organizationId`. When adding a new tenant-scoped model, add it to that extension's `TENANT_SCOPED_MODELS` set.
- Queue: Redis + BullMQ, chained jobs per pipeline stage
- LLM: Claude API via existing `AiProviderKey` model (Gemini and local Ollama providers also wired up — see `src/extraction/llm/providers/`, selected via `LLM_PROVIDER` env var)
- Embeddings: Voyage AI or local Ollama (check `Integration`/`EMBEDDING_PROVIDER` env var for configured provider before assuming)
- Parsing: `unpdf` (PDF), `mammoth` (DOCX), `@mozilla/readability` + `jsdom` (web)
- PDF generation (for Audit/Reports export): `pdfkit`
- Auth: JWT (access + refresh) via Passport, plus hashed API keys for programmatic callers
- Email: transactional email via Brevo's HTTP API (`src/mail/mail.service.ts`) — currently used for the member-invite email sent on `POST /auth/members`. Soft-fails (logs a warning, never throws) if `BREVO_API_KEY`/`MAIL_FROM_EMAIL` are unset, so member creation still works via the owner manually sharing the temporary password shown once in the API response (`CreatedMember.emailSent` tells the frontend which happened)
- Frontend: Next.js + React + `react-flow`, in a **separate repo** (`Synthea_Scholar_Frontend`), not this one — built out through Phase 8 and substantially extended since (see plan doc's later sections)

## Commands
```
npm run start:dev          # NestJS dev server (watch mode)
npx prisma migrate dev     # run migrations (add --create-only to hand-edit generated SQL before applying)
npx prisma studio          # inspect DB
npm run db:seed            # tsx prisma/seed.ts — seeds 2 orgs with owner users, for multi-tenant testing
npm run lint                # eslint --fix
npm run test               # unit tests
npm run test:e2e           # e2e tests (auth, document-visibility, multi-tenancy specs)
```

## Domain model
Organization (tenant root) + User/ApiKey (auth) + Documents → Chunks (+ embeddings) → Claims → Concepts → Relationships → Contradictions → Synthesis. Plus two workflow-tracking additions: `KnowledgeGap` (1:1 with a gap-flagged `Synthesis` row — triage state only, question/answer stays on `Synthesis`) and `AuditRun` (a point-in-time snapshot/report over existing `Contradiction`+gap data, not a new detection pass).
Schema for all of these lives in `prisma/schema.prisma`, appended to the existing framework models (Worker, AiProviderKey, Integration, Tool, Prompt, Task/Execution/ToolCall, Schedule, Conversation/Message, Log). See the plan doc Phase 1 for the original model definitions, and its later sections for what's been added since — do not redesign the schema from scratch.

**Member lifecycle:** `User.isPrimaryOwner` marks the org's original/founding owner (set only at org creation, seed.ts) — other owners can promote/demote/deactivate each other, but never the primary owner, and no one (including themselves) can demote/deactivate their own account. `User.disabledAt` is a soft-disable (blocks login only, distinct from `deleteMember`'s hard delete) for members specifically. `Organization.departments`/`teams` are curated `String[]` lists — editable only by the primary owner (`GET/PATCH /auth/organization/departments-teams`), read by anyone in the org, and enforced server-side (not just a frontend dropdown) — every other free-text "department/team/domain/owner" field across Members, Reports, Knowledge Gaps, and Contradictions now draws from this list rather than deriving suggestions from whatever values happen to already be in use.

**Contradiction fields beyond the original triage set:** `businessImpact` and `suggestedSeverity` are LLM-generated on the *same* detection call that produces `explanation` (no new LLM pass) — `suggestedSeverity` is purely informational and never auto-applied to the owner-confirmed `severity` field, so an AI guess is never conflated with an actual triage decision. `assignedUserId` is a real FK to `User` for accountability, alongside (not replacing) the free-text `assignedOwner` domain field. "Recommended Action" and "Claims Found"/"Conflicting Claims" are computed live at read time in `ContradictionsService`, not stored — the former is a deterministic template (review both documents, determine the current value, retire the outdated one), deliberately not LLM-generated, since it must never assert which claim is correct.

**Nav/product naming ≠ model naming** — the frontend renamed several pages to more business-friendly labels; the underlying models/routes did not change to match. When working across the stack, translate: Knowledge Base = Documents, Knowledge Map = Concepts, Risks & Contradictions = Contradictions, Reports = historical `AuditRun` browsing, Audit Center = running new `AuditRun`s, Knowledge Gaps = the `KnowledgeGap` triage page.

## Pipeline stages (each is a Tool invoked by Task/Execution)
1. `ParseDocument` → `ChunkDocument` → `EmbedChunks` (Phase 3)
2. `ExtractClaims` → `ResolveConcepts` → `BuildRelationships` (Phase 4)
3. `DetectContradictions` (Phase 5)
4. Query-time retrieval + `Synthesize` (Phase 6, not a background job — runs on request)

`Document.status` internally has ~11 granular values across these stages (see `src/ingestion/queue/ingestion.processor.ts`) — `analyzed` is the real terminal success state, not `chunked`. Never rename these for UI purposes; `src/ingestion/document-status.util.ts` maps them down to a 4-value display status (`pending`/`processing`/`indexed`/`failed`) instead. The frontend's terminal-status polling (`documents/page.tsx`) is keyed on the raw values — if you touch either side, keep both in sync by hand, there's no shared enum.

## Authentication & security (Phase 2 — build before anything is network-reachable)
- **Secure by default, opt out explicitly.** A global `JwtAuthGuard` (via `APP_GUARD`) protects every route. Only `@Public()`-decorated routes (e.g. `/health`) skip it. Never add a new controller/route without confirming it's covered by the global guard or intentionally marked public.
- **Two auth paths:** JWT (access + refresh) via Passport for interactive/user auth; hashed API keys (`ApiKeyGuard`) for programmatic/automation callers. Store only key hashes, never raw keys, after showing the raw value once at creation.
- **Multi-tenant (Phase 9, live):** each `Organization` is a hard data boundary — one owner `User` per org (seeded), plus owner-provisioned `member` accounts (query-only access) — no public `/auth/register` endpoint. Every tenant-scoped model requires `organizationId` in every query; the `tenant-scope.extension.ts` Prisma extension throws (not silently leaks) if it's missing. `member`/`owner` role is *within* an organization, not global. Owners can promote/demote members and deactivate/reactivate members (`disabledAt`, blocks login without deleting the account); the org's `isPrimaryOwner` can never be demoted or deactivated by anyone, including themselves — see the domain model note above.
- A document's `isPrivate` flag governs member-visible reads everywhere content derived from it could leak — `canSeePrivateDocuments(user)` (`src/auth/can-see-private-documents.util.ts`) is the single source of truth for this check, threaded through Synthesis/Contradictions/Concepts/Dashboard *and* `GET /documents/:id/file` (a member can download a cited document's source file iff it isn't private; a private one 404s for them rather than 403ing, so its existence isn't confirmed). Members still can't list/browse the Knowledge Base (`GET /documents`) at all — that boundary is a route-level `@Roles('owner')`, not privacy-gated, and is separate from the download check.
- Passwords: `bcrypt` hashed, never logged, never returned in any response.
- Every endpoint: `class-validator` DTOs + global `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })`.
- File uploads (ingestion endpoint): enforce max size, allow-list MIME types (pdf/docx/txt), sanitize filenames — don't trust client-supplied extensions.
- Rate limit everything via `@nestjs/throttler`, with a stricter limit on `/query` and `/documents` specifically (these trigger billable LLM calls).
- `helmet` for security headers; CORS locked to known origins, never `*`.
- All secrets via `@nestjs/config` reading `.env`; maintain `.env.example` with keys but no values; confirm `.env` is git-ignored.
- **Logging discipline:** the `Log` model must never contain passwords, tokens, API keys, or raw request bodies that might carry secrets — log metadata (route, user id, status, duration), not payloads.

## Hard rules
- Claim extraction prompts must return **strict JSON only** — no preamble, no markdown fences. Always parse defensively (try/catch, strip fences if present anyway).
- Never fabricate citations. A `Synthesis` result's citations must point to real `Claim`/`Document` rows that were actually retrieved.
- If retrieval finds nothing relevant, say so — don't let the model answer from general knowledge instead of the provided documents.
- Contradictions must include an attempted explanation (chemistry/context/version differences etc.), not just a flag that two claims disagree.
- Don't over-merge concepts — when in doubt during concept resolution, keep concepts separate rather than collapsing distinct ideas into one.
- Never commit `.env`, API keys, or credentials.
- Every new route must be covered by the global auth guard or explicitly marked `@Public()` — no exceptions, no "I'll add auth later."
- Every new tenant-scoped model must be added to `TENANT_SCOPED_MODELS` in `src/prisma/tenant-scope.extension.ts`, and every query against it must include `organizationId` — the extension throws on `findMany`/`update`/`delete`/`count`/etc. missing it, but does **not** cover `upsert` (checked by op name, `upsert` isn't in its guarded list) or raw `$queryRaw`/`$queryRawUnsafe` calls (pgvector similarity search bypasses the extension entirely) — those must be scoped by hand; see `retrieval.service.ts` for the pattern.
- Don't build the Neo4j graph DB or a full automated gap-detection/contradiction-resolution reasoner — these are explicit stretch goals, not MVP scope. The `KnowledgeGap`/`Contradiction` triage workflows (status/severity/assigned-owner) are manual, owner-driven tracking on top of the existing lightweight heuristics, not new detection logic — don't let "triage" work drift into building a smarter detector. `Contradiction.businessImpact`/`suggestedSeverity` (LLM-generated) stay within this boundary because they only describe/suggest for an *already-detected* contradiction and never auto-apply (`suggestedSeverity` is a dismissible chip the owner clicks to accept, not a value written to `severity` directly) — if a future ask wants the LLM to judge *which* claim is correct, or to auto-resolve/auto-assign anything, that's the stretch goal being asked for, not an incremental extension of this pattern.
- When a business-facing spec asks to rename/restructure something, check whether the underlying field is live/actively written (e.g. by a background pipeline) before renaming its values — prefer adding a display-only mapping layer (see `document-status.util.ts`) over renaming a field the pipeline itself still writes.

## Testing checkpoints
Use real documents (inverter manuals, research papers), not toy examples, when validating each phase. Specific test scenarios are listed under each phase in the plan doc — run them before marking a phase done.
