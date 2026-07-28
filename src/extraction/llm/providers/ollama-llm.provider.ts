import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { LlmProvider } from '../llm-provider.interface';

interface OllamaChatResponse {
  message: { role: string; content: string };
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;

// Local dev chat backend (Ollama). Currently serving gemma4:e4b.
@Injectable()
export class OllamaLlmProvider implements LlmProvider {
  constructor(private readonly config: ConfigService) {}

  async complete(systemPrompt: string, userMessage: string): Promise<string> {
    const baseUrl = this.config.get<string>('OLLAMA_LLM_URL') ?? 'http://localhost:11434';
    const model = this.config.get<string>('OLLAMA_LLM_MODEL') ?? 'gemma4:e4b';
    const timeoutMs = this.config.get<number>('OLLAMA_LLM_TIMEOUT_MS') ?? DEFAULT_TIMEOUT_MS;

    const response = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userMessage },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      throw new Error(`Ollama chat request failed (HTTP ${response.status}): ${errorBody.slice(0, 500)}`);
    }

    const body = (await response.json()) as OllamaChatResponse;
    return body.message.content;
  }
}
