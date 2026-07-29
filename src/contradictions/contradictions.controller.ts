import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ContradictionsService } from './contradictions.service';
import { ListContradictionsQueryDto } from './dto/list-contradictions-query.dto';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';

// Owner-only entirely -- members are restricted to Query, per product decision.
@Controller('contradictions')
@UseGuards(RolesGuard)
@Roles('owner')
export class ContradictionsController {
  constructor(private readonly contradictions: ContradictionsService) {}

  @Get()
  async list(@Query() query: ListContradictionsQueryDto) {
    return this.contradictions.list(query.status ?? 'open');
  }
}
