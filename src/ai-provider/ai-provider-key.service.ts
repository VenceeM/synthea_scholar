import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { EncryptionService } from './encryption.service';

const ENV_FALLBACK_KEYS: Record<string, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
};

/**
 * Resolves LLM provider API keys via the AiProviderKey model (encrypted at rest).
 * Falls back to a raw env var per provider when no active DB row exists yet, so a
 * fresh install works immediately without a manual key-registration step.
 */
@Injectable()
export class AiProviderKeyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    private readonly config: ConfigService,
  ) {}

  async getActiveKey(provider: string): Promise<string> {
    const row = await this.prisma.aiProviderKey.findFirst({
      where: { provider, isActive: true },
      orderBy: { createdAt: 'desc' },
    });
    if (row) return this.encryption.decrypt(row.encryptedKey);

    const envVar = ENV_FALLBACK_KEYS[provider];
    const envKey = envVar ? this.config.get<string>(envVar) : undefined;
    if (envKey) return envKey;

    throw new Error(
      `No active AiProviderKey for provider "${provider}" and no fallback env var set`,
    );
  }

  async registerKey(
    provider: string,
    label: string,
    rawKey: string,
  ): Promise<void> {
    await this.prisma.aiProviderKey.create({
      data: { provider, label, encryptedKey: this.encryption.encrypt(rawKey) },
    });
  }
}
