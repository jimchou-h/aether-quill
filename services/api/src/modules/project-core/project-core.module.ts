import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { ProjectCoreService } from './project-core.service';

@Module({
  imports: [PrismaModule],
  providers: [ProjectCoreService],
  exports: [ProjectCoreService],
})
export class ProjectCoreModule {}
