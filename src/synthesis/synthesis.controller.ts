import { Body, Controller, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { SynthesisService } from './synthesis.service';
import { CreateQueryDto } from './dto/create-query.dto';

@Controller('query')
export class SynthesisController {
  constructor(private readonly synthesis: SynthesisService) {}

  // No @Public() -- protected by the default global guard. Throttled since this
  // triggers a billable LLM call per Phase 2's rate-limiting rule.
  @Post()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async query(@Body() dto: CreateQueryDto) {
    return this.synthesis.answer(dto.question);
  }
}
