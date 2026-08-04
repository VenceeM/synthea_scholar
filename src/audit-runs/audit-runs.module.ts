import { Module } from '@nestjs/common';
import { AuditRunsController } from './audit-runs.controller';
import { AuditRunsService } from './audit-runs.service';
import { ContradictionsModule } from '../contradictions/contradictions.module';
import { SynthesisModule } from '../synthesis/synthesis.module';
import { LlmModule } from '../extraction/llm/llm.module';
import { PromptModule } from '../extraction/prompts/prompt.module';
import { DashboardModule } from '../dashboard/dashboard.module';

@Module({
  imports: [
    ContradictionsModule,
    SynthesisModule,
    LlmModule,
    PromptModule,
    DashboardModule,
  ],
  controllers: [AuditRunsController],
  providers: [AuditRunsService],
})
export class AuditRunsModule {}
