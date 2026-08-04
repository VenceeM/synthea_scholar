import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { LlmProvider } from '../llm-provider.interface';

interface OllamaChatResponse {
  message: { role: string; content: string };
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;

// Local dev chat backend (Ollama). Currently serving gemma4-64k:latest -- a hybrid-thinking
// model (e.g. a Qwen3 build) is NOT safe to configure here even with think:false/"/no_think"
// set: a community/unofficial GGUF's chat template can hard-code reasoning into every
// response regardless of that flag, silently burning the whole output budget on hidden
// `message.thinking` and leaving `message.content` empty on every call (confirmed against
// qcwind/qwen3-vl-8B-Q4_K_M, previously configured here).
@Injectable()
export class OllamaLlmProvider implements LlmProvider {
  constructor(private readonly config: ConfigService) {}

  async complete(systemPrompt: string, userMessage: string): Promise<string> {
    const baseUrl =
      this.config.get<string>('OLLAMA_LLM_URL') ?? 'http://localhost:11434';
    const model = this.config.get<string>('OLLAMA_LLM_MODEL') ?? 'gemma4:e4b';
    const timeoutMs =
      this.config.get<number>('OLLAMA_LLM_TIMEOUT_MS') ?? DEFAULT_TIMEOUT_MS;

    const response = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        // Hybrid-thinking models (e.g. Qwen3) default to emitting a hidden chain-of-thought
        // in `message.thinking` before the real answer in `message.content` -- for a small
        // extraction/classification prompt like ours, that reasoning alone can burn the
        // entire generation budget, leaving `content` empty and every downstream JSON.parse
        // failing. `think: false` skips straight to the answer. Ignored harmlessly by models
        // that don't support hybrid thinking.
        think: false,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userMessage },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      throw new Error(
        `Ollama chat request failed (HTTP ${response.status}): ${errorBody.slice(0, 500)}`,
      );
    }

    const body = (await response.json()) as OllamaChatResponse;
    return body.message.content;
  }
}
