import { Module } from '@nestjs/common';
import { ProjectCoreModule } from '../project-core/project-core.module';
import { TaskPromptsController } from './task-prompts.controller';
import { TaskPromptsService } from './task-prompts.service';

@Module({
  imports: [ProjectCoreModule],
  controllers: [TaskPromptsController],
  providers: [TaskPromptsService],
  exports: [TaskPromptsService],
})
export class TaskPromptsModule {}
