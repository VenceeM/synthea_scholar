import { Module } from '@nestjs/common';
import { ContradictionsController } from './contradictions.controller';
import { ContradictionsService } from './contradictions.service';

@Module({
  controllers: [ContradictionsController],
  providers: [ContradictionsService],
  exports: [ContradictionsService],
})
export class ContradictionsModule {}
