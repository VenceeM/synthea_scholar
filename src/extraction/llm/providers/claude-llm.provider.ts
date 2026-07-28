import { Injectable } from '@nestjs/common';
import Anthropic from '@anthropic-ai/sdk';
import { AiProviderKeyService } from '../../../ai-provider/ai-provider-key.service';
import type { LlmProvider } from '../llm-provider.interface';

const MODEL = 'claude-opus-5';

@Injectable()
export class ClaudeLlmProvider implements LlmProvider {
  constructor(private readonly aiProviderKeyService: AiProviderKeyService) {}

  /** Sends a single-turn request and returns the response text. Throws on a safety refusal. */
  async complete(systemPrompt: string, userMessage: string): Promise<string> {
    const apiKey = await this.aiProviderKeyService.getActiveKey('anthropic');
    const client = new Anthropic({ apiKey });

    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 4096,
      system: systemPrompt,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      messages: [{ role: 'user', content: userMessage }],
    });

    if (response.stop_reason === 'refusal') {
      throw new Error('Claude declined the request (safety refusal)');
    }

    const textBlock = response.content.find((block) => block.type === 'text');
    if (!textBlock || textBlock.type !== 'text') {
      throw new Error('Claude response contained no text block');
    }
    return textBlock.text;
  }
}
