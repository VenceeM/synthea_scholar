import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

@Injectable()
export class PromptService {
  constructor(private readonly prisma: PrismaService) {}

  /** Returns the stored system prompt for `name`, seeding it from `defaultText` on first use. */
  async getOrCreate(name: string, defaultText: string): Promise<string> {
    const existing = await this.prisma.prompt.findUnique({ where: { name } });
    if (existing) return existing.systemPrompt;
    const created = await this.prisma.prompt.create({
      data: { name, systemPrompt: defaultText },
    });
    return created.systemPrompt;
  }
}
