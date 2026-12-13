import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ProjectsModule } from '../projects/projects.module';
import { RagProxyController } from './rag-proxy.controller';

@Module({
  imports: [AuthModule, ProjectsModule],
  controllers: [RagProxyController],
})
export class RagProxyModule {}
