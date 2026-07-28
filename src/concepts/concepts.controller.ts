import { Controller, Get, Param, Query } from '@nestjs/common';
import { ConceptsService } from './concepts.service';
import { ListConceptsQueryDto } from './dto/list-concepts-query.dto';
import { ConceptGraphQueryDto } from './dto/concept-graph-query.dto';

@Controller('concepts')
export class ConceptsController {
  constructor(private readonly concepts: ConceptsService) {}

  @Get()
  async list(@Query() query: ListConceptsQueryDto) {
    const documentIds = query.documentIds
      ?.split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    return this.concepts.list(documentIds, query.limit ?? 100, query.offset ?? 0);
  }

  @Get(':id/graph')
  async graph(@Param('id') id: string, @Query() query: ConceptGraphQueryDto) {
    return this.concepts.getGraph(id, query.hops ?? 1);
  }
}
