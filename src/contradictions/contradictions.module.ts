import { Module } from '@nestjs/common';
import { ContradictionsController } from './contradictions.controller';
import { ContradictionsService } from './contradictions.service';

@Module({
  controllers: [ContradictionsController],
  providers: [ContradictionsService],
})
export class ContradictionsModule {}
