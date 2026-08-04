import { Module } from '@nestjs/common';
import { LlmModule } from './llm/llm.module';
import { PromptModule } from './prompts/prompt.module';
import { EmbeddingModule } from '../ingestion/embedding/embedding.module';
import { ExtractionService } from './claims/extraction.service';
import { ConceptEmbeddingRepository } from './concepts/concept-embedding.repository';
import { ConceptResolutionService } from './concepts/concept-resolution.service';
import { ContradictionService } from './contradictions/contradiction.service';

@Module({
  imports: [LlmModule, PromptModule, EmbeddingModule],
  providers: [
    ExtractionService,
    ConceptEmbeddingRepository,
    ConceptResolutionService,
    ContradictionService,
  ],
  exports: [ExtractionService, ConceptResolutionService, ContradictionService],
})
export class ExtractionModule {}
