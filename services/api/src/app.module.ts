import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AuthModule } from './modules/auth/auth.module';
import { ProjectsModule } from './modules/projects/projects.module';
import { DocumentsModule } from './modules/documents/documents.module';
import { PromptTemplatesModule } from './modules/prompt-templates/prompt-templates.module';
import { TaskPromptsModule } from './modules/task-prompts/task-prompts.module';
import { ObservabilityModule } from './observability/observability.module';
import { RagProxyModule } from './modules/rag-proxy/rag-proxy.module';
import { HealthController } from './health.controller';
import { ApiReadinessService } from './api-readiness.service';
import { WorkspaceReadinessInterceptor } from './interceptors/workspace-readiness.interceptor';
import { PrismaModule } from './prisma/prisma.module';

@Module({
  imports: [
    PrismaModule,
    AuthModule,
    ProjectsModule,
    DocumentsModule,
    PromptTemplatesModule,
    TaskPromptsModule,
    ObservabilityModule,
    RagProxyModule,
  ],
  controllers: [HealthController],
  providers: [
    ApiReadinessService,
    { provide: APP_INTERCEPTOR, useClass: WorkspaceReadinessInterceptor },
  ],
})
export class AppModule {}
