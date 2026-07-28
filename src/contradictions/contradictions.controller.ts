import { Controller, Get, Query } from '@nestjs/common';
import { ContradictionsService } from './contradictions.service';
import { ListContradictionsQueryDto } from './dto/list-contradictions-query.dto';

@Controller('contradictions')
export class ContradictionsController {
  constructor(private readonly contradictions: ContradictionsService) {}

  @Get()
  async list(@Query() query: ListContradictionsQueryDto) {
    return this.contradictions.list(query.status ?? 'open');
  }
}
