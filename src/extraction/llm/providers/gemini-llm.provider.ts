import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { LlmProvider } from '../llm-provider.interface';
import { RateLimitError } from '../rate-limit.error';

interface GeminiGenerateContentResponse {
  candidates?: {
    content?: { parts?: { text?: string }[] };
    finishReason?: string;
  }[];
  promptFeedback?: { blockReason?: string };
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MODEL = 'gemini-2.5-flash';
const DEFAULT_RETRY_DELAY_MS = 30_000;
const MAX_RETRY_DELAY_MS = 65_000;

// Extracts the actual wait time Google's API tells us to use, from either the structured
// RetryInfo detail ({"retryDelay": "31s"}) or the fallback "Please retry in 31.6s" text --
// falls back to DEFAULT_RETRY_DELAY_MS if neither parses.
function parseRetryDelayMs(errorBody: string): number {
  try {
    const parsed = JSON.parse(errorBody) as {
      error?: {
        message?: string;
        details?: { ['@type']?: string; retryDelay?: string }[];
      };
    };
    const retryInfo = parsed.error?.details?.find((d) =>
      d['@type']?.includes('RetryInfo'),
    );
    const structuredMatch = /^([\d.]+)s$/.exec(retryInfo?.retryDelay ?? '');
    if (structuredMatch)
      return clampRetryDelay(parseFloat(structuredMatch[1]) * 1000);

    const textMatch = /retry in ([\d.]+)s/i.exec(parsed.error?.message ?? '');
    if (textMatch) return clampRetryDelay(parseFloat(textMatch[1]) * 1000);
  } catch {
    // fall through to default
  }
  return DEFAULT_RETRY_DELAY_MS;
}

function clampRetryDelay(ms: number): number {
  return Math.min(Math.max(ms, 1000), MAX_RETRY_DELAY_MS);
}

// Testing/comparison provider alongside Claude and Ollama -- see LlmService for selection.
@Injectable()
export class GeminiLlmProvider implements LlmProvider {
  constructor(private readonly config: ConfigService) {}

  async complete(systemPrompt: string, userMessage: string): Promise<string> {
    const apiKey = this.config.get<string>('GEMINI_API_KEY');
    if (!apiKey) throw new Error('GEMINI_API_KEY is not configured');

    const model = this.config.get<string>('GEMINI_MODEL') ?? DEFAULT_MODEL;
    const timeoutMs =
      this.config.get<number>('GEMINI_TIMEOUT_MS') ?? DEFAULT_TIMEOUT_MS;

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userMessage }] }],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );

    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      if (response.status === 429) {
        throw new RateLimitError(
          `Gemini request failed (HTTP 429): ${errorBody.slice(0, 500)}`,
          parseRetryDelayMs(errorBody),
        );
      }
      throw new Error(
        `Gemini request failed (HTTP ${response.status}): ${errorBody.slice(0, 500)}`,
      );
    }

    const body = (await response.json()) as GeminiGenerateContentResponse;
    if (body.promptFeedback?.blockReason) {
      throw new Error(
        `Gemini blocked the request: ${body.promptFeedback.blockReason}`,
      );
    }

    const text = body.candidates?.[0]?.content?.parts
      ?.map((p) => p.text ?? '')
      .join('');
    if (!text) throw new Error('Gemini response contained no text');
    return text;
  }
}
