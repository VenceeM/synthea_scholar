import { Module } from '@nestjs/common';
import { EncryptionService } from './encryption.service';
import { AiProviderKeyService } from './ai-provider-key.service';

@Module({
  providers: [EncryptionService, AiProviderKeyService],
  exports: [AiProviderKeyService],
})
export class AiProviderModule {}
