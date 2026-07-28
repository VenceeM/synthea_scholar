// jsdom's dependency tree includes modern ESM-only packages Jest's CJS loader can't
// process. It's only used by DocumentParserService.parseWeb, which no e2e suite here
// exercises (validated separately via tsx against a live page) -- so it's stubbed out
// rather than fighting the transform chain for a path under test.
class JSDOM {
  constructor() {
    throw new Error('jsdom is mocked out in the Jest environment; not exercised by this test suite.');
  }
}
module.exports = { JSDOM };
