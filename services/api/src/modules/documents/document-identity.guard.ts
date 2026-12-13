import { createHash, timingSafeEqual } from 'node:crypto';
import {
  CanActivate,
  ExecutionContext,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { verifyDocumentScope } from '../auth/document-scope';

export interface DocumentReadRequest extends Request {
  user?: { userId?: string };
  verifiedDocumentProject?: string;
}

export function requireDocumentServiceToken(configured: string | undefined, supplied: unknown) {
  const expected = configured?.trim();
  if (!expected || typeof supplied !== 'string' || !supplied) {
    throw new UnauthorizedException();
  }
  const hash = (token: string) => createHash('sha256').update(token).digest();
  if (!timingSafeEqual(hash(expected), hash(supplied))) throw new UnauthorizedException();
}

@Injectable()
export class WorkerDocumentGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    requireDocumentServiceToken(
      process.env.DOCS_WORKER_TOKEN,
      request.headers['x-aq-worker-token']
    );
    return true;
  }
}

@Injectable()
export class RagDocumentReadGuard extends JwtAuthGuard {
  canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<DocumentReadRequest>();
    requireDocumentServiceToken(process.env.DOCS_RAG_TOKEN, request.headers['x-aq-rag-token']);
    const grant = request.headers['x-aq-docs-scope'];
    if (grant === undefined) return super.canActivate(context);
    if (request.headers.authorization !== undefined || typeof grant !== 'string') {
      throw new UnauthorizedException();
    }
    const { projectId } = request.params;
    if (typeof projectId !== 'string' || !verifyDocumentScope(grant, projectId)) {
      throw new NotFoundException('未找到项目');
    }
    request.verifiedDocumentProject = projectId;
    return true;
  }
}
