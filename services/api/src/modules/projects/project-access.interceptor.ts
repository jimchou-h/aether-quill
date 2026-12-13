import { type CallHandler, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import type { NestInterceptor } from '@nestjs/common';
import type { Request } from 'express';
import { Observable } from 'rxjs';
import { usePostgresPersistence } from '../../persistence/use-postgres';
import { ProjectsService } from './projects.service';

@Injectable()
export class ProjectAccessInterceptor implements NestInterceptor {
  constructor(@Inject(ProjectsService) private readonly projects: ProjectsService) {}

  async intercept(context: ExecutionContext, next: CallHandler) {
    const request = context.switchToHttp().getRequest<Request & { user?: { userId?: string } }>();
    const projectId = request.params.projectId ?? request.params.id;
    const userId = request.user?.userId;
    if (!usePostgresPersistence() || typeof projectId !== 'string' || !userId) {
      return next.handle();
    }
    const run = await this.projects.prepareCommittedProjectAccess(projectId, userId);
    return new Observable((subscriber) => run(() => next.handle().subscribe(subscriber)));
  }
}
