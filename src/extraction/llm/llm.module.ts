import { Module } from '@nestjs/common';
import { AiProviderModule } from '../../ai-provider/ai-provider.module';
import { LlmService } from './llm.service';
import { ClaudeLlmProvider } from './providers/claude-llm.provider';
import { OllamaLlmProvider } from './providers/ollama-llm.provider';
import { GeminiLlmProvider } from './providers/gemini-llm.provider';

@Module({
  imports: [AiProviderModule],
  providers: [
    LlmService,
    ClaudeLlmProvider,
    OllamaLlmProvider,
    GeminiLlmProvider,
  ],
  exports: [LlmService],
})
export class LlmModule {}
