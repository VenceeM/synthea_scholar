// Lets a provider tell LlmService exactly how long the API asked us to wait, instead of
// LlmService guessing with a fixed backoff schedule that may be far too short.
export class RateLimitError extends Error {
  constructor(
    message: string,
    public readonly retryAfterMs: number,
  ) {
    super(message);
    this.name = 'RateLimitError';
  }
}
