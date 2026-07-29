import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { SynthesisService } from './synthesis.service';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';

// Owner-only entirely -- members are restricted to asking new questions (POST /query),
// not browsing past synthesis results, per product decision.
@Controller('synthesis')
@UseGuards(RolesGuard)
@Roles('owner')
export class SynthesisResultController {
  constructor(private readonly synthesis: SynthesisService) {}

  @Get(':id')
  async findOne(@Param('id') id: string) {
    return this.synthesis.findById(id);
  }
}
