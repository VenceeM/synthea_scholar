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

/** Raw internal status values that map to a given display bucket -- for server-side filtering. */
export function rawStatusesForDisplay(display: DisplayStatus): string[] {
  return Object.entries(STATUS_TO_DISPLAY)
    .filter(([, d]) => d === display)
    .map(([raw]) => raw);
}
