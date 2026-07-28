import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClaudeLlmProvider } from './providers/claude-llm.provider';
import { OllamaLlmProvider } from './providers/ollama-llm.provider';
import type { LlmProvider } from './llm-provider.interface';

@Injectable()
export class LlmService implements LlmProvider {
  private readonly provider: LlmProvider;

  constructor(config: ConfigService, claudeProvider: ClaudeLlmProvider, ollamaProvider: OllamaLlmProvider) {
    const providerName = config.get<string>('LLM_PROVIDER') ?? 'claude';
    this.provider = providerName === 'ollama' ? ollamaProvider : claudeProvider;
  }

  complete(systemPrompt: string, userMessage: string): Promise<string> {
    return this.provider.complete(systemPrompt, userMessage);
  }
}
