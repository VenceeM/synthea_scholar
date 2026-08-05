import {
  toDisplayStatus,
  isDocumentDeletable,
  rawStatusesForDisplay,
  STALE_DOCUMENT_THRESHOLD_MS,
} from './document-status.util';

describe('document-status.util', () => {
  describe('toDisplayStatus', () => {
    it('maps every known pipeline stage to its 4-value display bucket', () => {
      expect(toDisplayStatus('pending')).toBe('pending');
      expect(toDisplayStatus('parsing')).toBe('processing');
      expect(toDisplayStatus('chunking')).toBe('processing');
      expect(toDisplayStatus('embedding')).toBe('processing');
      expect(toDisplayStatus('chunked')).toBe('processing');
      expect(toDisplayStatus('extracting_claims')).toBe('processing');
      expect(toDisplayStatus('resolving_concepts')).toBe('processing');
      expect(toDisplayStatus('building_relationships')).toBe('processing');
      expect(toDisplayStatus('understood')).toBe('processing');
      expect(toDisplayStatus('detecting_contradictions')).toBe('processing');
      expect(toDisplayStatus('analyzed')).toBe('indexed');
      expect(toDisplayStatus('failed')).toBe('failed');
    });

    it('defaults an unrecognized raw status to "processing" rather than throwing', () => {
      expect(toDisplayStatus('some_future_stage_not_yet_mapped')).toBe(
        'processing',
      );
    });
  });

  describe('isDocumentDeletable', () => {
    it('is always deletable once analyzed, regardless of how recently it updated', () => {
      expect(isDocumentDeletable('analyzed', new Date())).toBe(true);
    });

    it('is always deletable once failed, regardless of how recently it updated', () => {
      expect(isDocumentDeletable('failed', new Date())).toBe(true);
    });

    it('is not deletable while actively in-flight and recently updated', () => {
      const justNow = new Date(Date.now() - 1000);
      expect(isDocumentDeletable('extracting_claims', justNow)).toBe(false);
    });

    it('becomes deletable once a non-terminal status has been stale past the threshold (orphaned job)', () => {
      const staleTime = new Date(
        Date.now() - STALE_DOCUMENT_THRESHOLD_MS - 1000,
      );
      expect(isDocumentDeletable('extracting_claims', staleTime)).toBe(true);
    });

    it('is not yet deletable one second before the stale threshold', () => {
      const almostStale = new Date(
        Date.now() - STALE_DOCUMENT_THRESHOLD_MS + 1000,
      );
      expect(isDocumentDeletable('embedding', almostStale)).toBe(false);
    });
  });

  describe('rawStatusesForDisplay', () => {
    it('returns every raw status that maps to "processing"', () => {
      const raw = rawStatusesForDisplay('processing');
      expect(raw).toEqual(
        expect.arrayContaining([
          'parsing',
          'chunking',
          'embedding',
          'chunked',
          'extracting_claims',
          'resolving_concepts',
          'building_relationships',
          'understood',
          'detecting_contradictions',
        ]),
      );
      expect(raw).not.toContain('analyzed');
      expect(raw).not.toContain('failed');
      expect(raw).not.toContain('pending');
    });

    it('returns exactly one raw status for "indexed" and "failed"', () => {
      expect(rawStatusesForDisplay('indexed')).toEqual(['analyzed']);
      expect(rawStatusesForDisplay('failed')).toEqual(['failed']);
    });

    it('stays in sync with toDisplayStatus for every raw status it returns', () => {
      (['pending', 'processing', 'indexed', 'failed'] as const).forEach(
        (display) => {
          for (const raw of rawStatusesForDisplay(display)) {
            expect(toDisplayStatus(raw)).toBe(display);
          }
        },
      );
    });
  });
});
