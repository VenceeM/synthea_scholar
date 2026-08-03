export type DisplayStatus = 'pending' | 'processing' | 'indexed' | 'failed';

// Maps the pipeline's real internal stage names (src/ingestion/queue/ingestion.processor.ts)
// to the 4 business-friendly buckets shown in the UI. The internal values are never renamed --
// this is a display-only simplification, kept separate so the pipeline's own status writes
// and the frontend's terminal-status polling (keyed on the raw value) are untouched.
const STATUS_TO_DISPLAY: Record<string, DisplayStatus> = {
  pending: 'pending',
  parsing: 'processing',
  chunking: 'processing',
  embedding: 'processing',
  chunked: 'processing',
  extracting_claims: 'processing',
  resolving_concepts: 'processing',
  building_relationships: 'processing',
  understood: 'processing',
  detecting_contradictions: 'processing',
  analyzed: 'indexed',
  failed: 'failed',
};

export function toDisplayStatus(status: string): DisplayStatus {
  return STATUS_TO_DISPLAY[status] ?? 'processing';
}

// Non-terminal documents stuck longer than this are treated as orphaned rather than
// in-flight -- e.g. the dev-server process that owned the BullMQ job died and no worker
// was ever alive afterward to run BullMQ's stalled-job detection, so
// handleStageFailure/onJobFailed in ingestion.processor.ts never got the chance to flip
// the row to 'failed'. Real pipeline runs finish well under this window.
export const STALE_DOCUMENT_THRESHOLD_MS = 15 * 60 * 1000;

/** Whether a document is safe to hard-delete: reached a terminal status, or has been stuck long enough to be orphaned. */
export function isDocumentDeletable(status: string, updatedAt: Date): boolean {
  if (status === 'analyzed' || status === 'failed') return true;
  return Date.now() - updatedAt.getTime() > STALE_DOCUMENT_THRESHOLD_MS;
}

/** Raw internal status values that map to a given display bucket -- for server-side filtering. */
export function rawStatusesForDisplay(display: DisplayStatus): string[] {
  return Object.entries(STATUS_TO_DISPLAY)
    .filter(([, d]) => d === display)
    .map(([raw]) => raw);
}
