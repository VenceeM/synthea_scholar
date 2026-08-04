import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClaudeLlmProvider } from './providers/claude-llm.provider';
import { OllamaLlmProvider } from './providers/ollama-llm.provider';
import { GeminiLlmProvider } from './providers/gemini-llm.provider';
import type { LlmProvider } from './llm-provider.interface';
import { RateLimitError } from './rate-limit.error';

const MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 3000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

@Injectable()
export class LlmService implements LlmProvider {
  private readonly logger = new Logger(LlmService.name);
  private readonly provider: LlmProvider;

  constructor(
    config: ConfigService,
    claudeProvider: ClaudeLlmProvider,
    ollamaProvider: OllamaLlmProvider,
    geminiProvider: GeminiLlmProvider,
  ) {
    const providerName = config.get<string>('LLM_PROVIDER') ?? 'claude';
    this.provider =
      providerName === 'ollama'
        ? ollamaProvider
        : providerName === 'gemini'
          ? geminiProvider
          : claudeProvider;
  }

  // Concurrent callers (e.g. a member's query landing mid-ingestion) can collide on a
  // shared, low per-minute rate limit -- retry before giving up, same pattern as
  // EmbeddingService.embedBatchWithRetry. When the provider tells us exactly how long to
  // wait (RateLimitError), use that instead of guessing -- Gemini has asked for waits as
  // long as ~60s, far longer than a blind fixed backoff would ever cover.
  async complete(systemPrompt: string, userMessage: string): Promise<string> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        return await this.provider.complete(systemPrompt, userMessage);
      } catch (err) {
        lastError = err;
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `LLM call attempt ${attempt}/${MAX_RETRIES} failed: ${message}`,
        );
        if (attempt < MAX_RETRIES) {
          const delay =
            err instanceof RateLimitError
              ? err.retryAfterMs
              : RETRY_BASE_DELAY_MS * attempt;
          this.logger.warn(`Retrying in ${delay}ms`);
          await sleep(delay);
        }
      }
    }
    throw lastError;
  }

  // Weaker/local models occasionally return syntactically broken JSON for an otherwise-correct
  // prompt (confirmed on gemma4-64k -- an unclosed nested array, mismatched braces) even though
  // the same prompt succeeds on a retry. A grammar-constrained decoding mode (Ollama's
  // `format: "json"`) was tried and reverted: it forces a top-level JSON *object*, which breaks
  // every prompt whose schema is a top-level array (ExtractClaims, DetectContradictions) --
  // confirmed by replay, one response wrapped the whole array as a string value inside a bogus
  // object. Re-sampling the whole completion is shape-agnostic and doesn't fight the prompt.
  async completeJson<T>(
    systemPrompt: string,
    userMessage: string,
    parse: (raw: string) => T,
    maxAttempts = 2,
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const raw = await this.complete(systemPrompt, userMessage);
      try {
        return parse(raw);
      } catch (err) {
        lastError = err;
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `LLM JSON parse attempt ${attempt}/${maxAttempts} failed: ${message}`,
        );
      }
    }
    throw lastError;
  }
}
