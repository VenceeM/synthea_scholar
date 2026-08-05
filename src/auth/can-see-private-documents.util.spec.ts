import { canSeePrivateDocuments } from './can-see-private-documents.util';

describe('canSeePrivateDocuments', () => {
  it('allows an owner to see private documents', () => {
    expect(canSeePrivateDocuments({ role: 'owner' })).toBe(true);
  });

  it('blocks a member from seeing private documents', () => {
    expect(canSeePrivateDocuments({ role: 'member' })).toBe(false);
  });

  // API-key callers carry role: '' (ApiKeyStrategy) -- deliberately treated as member-equivalent
  // for privacy regardless of granted scopes, per the util's own comment. A future scope
  // addition must not accidentally widen this default.
  it('blocks an API-key caller (role "") from seeing private documents', () => {
    expect(canSeePrivateDocuments({ role: '' })).toBe(false);
  });

  it('blocks any unrecognized role string rather than defaulting to visible', () => {
    expect(canSeePrivateDocuments({ role: 'admin' })).toBe(false);
  });
});
