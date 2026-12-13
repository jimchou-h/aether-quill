import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import type { Request } from 'express';
import { ApiReadinessService } from '../api-readiness.service';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

@Injectable()
export class WorkspaceReadinessInterceptor implements NestInterceptor {
  constructor(private readonly readiness: ApiReadinessService) {}

  async intercept(context: ExecutionContext, next: CallHandler) {
    const request = context.switchToHttp().getRequest<Request>();
    if (request.path.startsWith('/api/') && WRITE_METHODS.has(request.method)) {
      await this.readiness.requireReady();
    }
    return next.handle();
  }
}
