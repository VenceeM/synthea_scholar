import { Controller, Get, Param } from '@nestjs/common';
import { SynthesisService } from './synthesis.service';

@Controller('synthesis')
export class SynthesisResultController {
  constructor(private readonly synthesis: SynthesisService) {}

  @Get(':id')
  async findOne(@Param('id') id: string) {
    return this.synthesis.findById(id);
  }
}
