import { Module } from '@nestjs/common';
import { LlmModule } from '../extraction/llm/llm.module';
import { PromptModule } from '../extraction/prompts/prompt.module';
import { EmbeddingModule } from '../ingestion/embedding/embedding.module';
import { RetrievalService } from './retrieval.service';
import { SynthesisService } from './synthesis.service';
import { SynthesisController } from './synthesis.controller';
import { SynthesisResultController } from './synthesis-result.controller';

@Module({
  imports: [LlmModule, PromptModule, EmbeddingModule],
  controllers: [SynthesisController, SynthesisResultController],
  providers: [RetrievalService, SynthesisService],
  exports: [SynthesisService],
})
export class SynthesisModule {}
