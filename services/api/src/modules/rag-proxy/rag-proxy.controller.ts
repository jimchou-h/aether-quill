import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import {
  Body,
  Controller,
  Get,
  HttpException,
  Param,
  Post,
  Request,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import axios from 'axios';
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ragGatewayHeaders } from '../auth/rag-gateway-auth';
import { usePostgresPersistence } from '../../persistence/use-postgres';
import { ProjectsService } from '../projects/projects.service';
import {
  inputProjectId,
  workbenchContextInput,
  workbenchDraftInput,
  workbenchGenerateInput,
  workbenchPreviewInput,
  workbenchProjectId,
} from './rag-author-input';

interface AuthenticatedRequest extends ExpressRequest {
  user?: { userId: string };
}

@Controller('api')
@UseGuards(JwtAuthGuard)
export class RagProxyController {
  constructor(private readonly projectsService: ProjectsService) {}

  @Get('projects/:projectId/context')
  getContext(
    @Param('projectId') requestedProjectId: string,
    @Request() req: AuthenticatedRequest,
    @Res() res: ExpressResponse
  ) {
    const projectId = workbenchProjectId(requestedProjectId);
    return this.withProjectAccess(projectId, req, false, async (userId) => {
      res.status(200).json(await this.projectsService.readWorkbenchRagContext(projectId, userId));
    });
  }

  @Post('projects/:projectId/context')
  async prepareContext(
    @Param('projectId') requestedProjectId: string,
    @Body() body: unknown,
    @Request() req: AuthenticatedRequest,
    @Res() res: ExpressResponse
  ) {
    const projectId = workbenchProjectId(requestedProjectId);
    await this.withProjectAccess(projectId, req, true, (userId) => {
      const { selectedEventIds } = workbenchContextInput(body);
      return this.withCancellation(req, res, async (signal) => {
        await this.projectsService.prepareWorkbenchRagContext(
          projectId,
          userId,
          selectedEventIds,
          signal
        );
        signal.throwIfAborted();
        res.status(200).json({ ok: true, projectId, updatedAt: new Date().toISOString() });
      });
    });
  }

  @Post('preview-retrieval')
  async previewRetrieval(
    @Body() body: unknown,
    @Request() req: AuthenticatedRequest,
    @Res() res: ExpressResponse
  ) {
    const projectId = inputProjectId(body);
    await this.withProjectAccess(projectId, req, false, (userId) => {
      const input = workbenchPreviewInput(body);
      return this.withCancellation(req, res, async (signal) => {
        const projectCtx = await this.projectsService.readWorkbenchRagContext(projectId, userId);
        signal.throwIfAborted();
        return this.relay(
          '/api/preview-retrieval',
          projectId,
          { ...input, projectCtx },
          res,
          signal
        );
      });
    });
  }

  @Post('generate')
  generate(
    @Body() body: unknown,
    @Request() req: AuthenticatedRequest,
    @Res() res: ExpressResponse
  ) {
    return this.generateWithContext('/api/generate', body, workbenchGenerateInput, req, res);
  }

  @Post('generate/draft')
  generateDraft(
    @Body() body: unknown,
    @Request() req: AuthenticatedRequest,
    @Res() res: ExpressResponse
  ) {
    return this.generateWithContext('/api/generate/draft', body, workbenchDraftInput, req, res);
  }

  private async generateWithContext(
    path: '/api/generate' | '/api/generate/draft',
    body: unknown,
    parse: typeof workbenchGenerateInput | typeof workbenchDraftInput,
    req: AuthenticatedRequest,
    res: ExpressResponse
  ) {
    const projectId = inputProjectId(body);
    await this.withProjectAccess(projectId, req, true, (userId) => {
      const { selectedEventIds, upstreamBody } = parse(body);
      return this.withCancellation(req, res, async (signal) => {
        await this.projectsService.prepareWorkbenchRagContext(
          projectId,
          userId,
          selectedEventIds,
          signal
        );
        signal.throwIfAborted();
        await this.relay(path, projectId, upstreamBody, res, signal);
      });
    });
  }

  private async withProjectAccess<T>(
    projectId: string,
    req: AuthenticatedRequest,
    write: boolean,
    action: (userId: string) => T
  ): Promise<T> {
    const userId = req.user?.userId;
    if (!userId) throw new UnauthorizedException();
    const authorized = () => {
      this.projectsService.checkAccess(
        projectId,
        userId,
        write ? ['owner', 'editor'] : ['owner', 'editor', 'viewer']
      );
      return action(userId);
    };
    if (!usePostgresPersistence()) return authorized();
    const run = await this.projectsService.prepareCommittedProjectAccess(projectId, userId);
    return run(authorized);
  }

  private async withCancellation(
    req: ExpressRequest,
    res: ExpressResponse,
    action: (signal: AbortSignal) => Promise<void>
  ) {
    const abortController = new AbortController();
    const abort = () => abortController.abort();
    const close = () => {
      if (!res.writableFinished) abort();
    };
    req.once('aborted', abort);
    res.once('close', close);
    if (req.aborted || res.destroyed) abort();
    try {
      abortController.signal.throwIfAborted();
      await action(abortController.signal);
    } catch (error) {
      if (abortController.signal.aborted || res.destroyed) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException('RAG 编排服务不可用');
    } finally {
      req.off('aborted', abort);
      res.off('close', close);
    }
  }

  private async relay(
    path: '/api/preview-retrieval' | '/api/generate' | '/api/generate/draft',
    projectId: string,
    body: Record<string, unknown>,
    res: ExpressResponse,
    signal: AbortSignal
  ) {
    const headers = ragGatewayHeaders(projectId);
    if (!headers['x-aq-rag-gateway-token'] || !headers['x-aq-docs-scope']) {
      throw new ServiceUnavailableException('RAG 编排服务不可用');
    }
    const ragUrl = process.env.RAG_ORCHESTRATOR_URL || 'http://localhost:3001';
    const upstream = await axios.post<Readable>(
      `${ragUrl.replace(/\/+$/, '')}${path}`,
      {
        ...body,
        projectId,
      },
      {
        headers,
        maxRedirects: 0,
        responseType: 'stream',
        signal,
        timeout: path === '/api/preview-retrieval' ? 120000 : 0,
        validateStatus: () => true,
      }
    );
    if (upstream.status !== 400 && (upstream.status < 200 || upstream.status >= 300)) {
      upstream.data.destroy();
      throw new ServiceUnavailableException('RAG 编排服务不可用');
    }
    res.status(upstream.status);
    for (const name of [
      'content-type',
      'cache-control',
      'x-accel-buffering',
      'x-request-id',
      'x-trace-id',
    ]) {
      const value = upstream.headers[name];
      if (typeof value === 'string') res.setHeader(name, value);
    }
    await pipeline(upstream.data, res, { signal });
  }
}
