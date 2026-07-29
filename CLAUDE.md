# Synthea Scholar

AI knowledge synthesis engine: ingests documents, extracts claims, builds a concept graph, detects contradictions, and answers questions with cited, structured synthesis. Built as a product on top of the existing AI Automation Framework — reuse its Task/Execution/ToolCall/Log pattern, don't build a parallel job system.

Full phase-by-phase build plan: `docs/synthea-scholar-project-plan.md`. Read it before starting any phase. Work through phases in order; don't start Phase N+1 until Phase N's "Done when" checklist passes.

## Stack
- API: NestJS (existing app, extend it — don't scaffold a new one)
- DB: PostgreSQL + Prisma + `pgvector` extension (single-tenant through Phase 8; Phase 9 adds `Organization`-based multi-tenancy — see plan doc, don't start early)
- Queue: Redis + BullMQ, chained jobs per pipeline stage
- LLM: Claude API via existing `AiProviderKey` model
- Embeddings: Voyage AI (check `Integration` model for configured provider before assuming)
- Parsing: `unpdf` (PDF), `mammoth` (DOCX), `@mozilla/readability` + `jsdom` (web)
- Auth: JWT (access + refresh) via Passport, plus hashed API keys for programmatic callers
- Frontend (Phase 8 only, do not start early): Next.js + React + `react-flow`

## Commands
```
npm run start:dev          # NestJS dev server
npx prisma migrate dev     # run migrations
npx prisma studio          # inspect DB
npm run test               # unit tests
npm run test:e2e           # e2e tests
```
(Update these once actual package.json scripts are confirmed — do not assume, check package.json.)

## Domain model
User/ApiKey (auth) + Documents → Chunks (+ embeddings) → Claims → Concepts → Relationships → Contradictions → Synthesis.
Schema for all of these lives in `prisma/schema.prisma`, appended to the existing framework models (Worker, AiProviderKey, Integration, Tool, Prompt, Task/Execution/ToolCall, Schedule, Conversation/Message, Log). See the plan doc Phase 1 for full model definitions — do not redesign the schema from scratch.

## Pipeline stages (each is a Tool invoked by Task/Execution)
1. `ParseDocument` → `ChunkDocument` → `EmbedChunks` (Phase 3)
2. `ExtractClaims` → `ResolveConcepts` → `BuildRelationships` (Phase 4)
3. `DetectContradictions` (Phase 5)
4. Query-time retrieval + `Synthesize` (Phase 6, not a background job — runs on request)

## Authentication & security (Phase 2 — build before anything is network-reachable)
- **Secure by default, opt out explicitly.** A global `JwtAuthGuard` (via `APP_GUARD`) protects every route. Only `@Public()`-decorated routes (e.g. `/health`) skip it. Never add a new controller/route without confirming it's covered by the global guard or intentionally marked public.
- **Two auth paths:** JWT (access + refresh) via Passport for interactive/user auth; hashed API keys (`ApiKeyGuard`) for programmatic/automation callers. Store only key hashes, never raw keys, after showing the raw value once at creation.
- **Single-tenant (through Phase 8):** one seeded owner `User`, plus owner-provisioned `member` accounts (read/query access only) — no public `/auth/register` endpoint. Org scoping is deliberately out until Phase 9; don't add it early.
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
- Stay single-tenant through Phase 8 — the owner/member role split is roles *within one account*, not org scoping. Don't add `organizationId`/tenant scoping to any model until Phase 9, and when you do, follow that phase's plan doc section exactly (row-level tenancy + enforced auto-scoping middleware, not just an FK).
- Don't build the Neo4j graph DB or full gap-detection reasoner unless the plan doc's Phase 5/6 notes say otherwise — these are explicit stretch goals, not MVP scope.

## Testing checkpoints
Use real documents (inverter manuals, research papers), not toy examples, when validating each phase. Specific test scenarios are listed under each phase in the plan doc — run them before marking a phase done.
