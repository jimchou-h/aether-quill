import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import {
  RagDocumentReadGuard,
  WorkerDocumentGuard,
  type DocumentReadRequest,
} from './document-identity.guard';
import { DocumentsService } from './documents.service';
import type {
  DocumentIndexAssignment,
  DocumentRecord,
  IndexedChunkInput,
} from './documents.entity';

interface DocumentUserRequest {
  user?: { userId?: string };
}

function userId(request: DocumentUserRequest): string {
  if (!request.user?.userId) throw new UnauthorizedException();
  return request.user.userId;
}

function publicDocument({
  id,
  projectId,
  title,
  content,
  docType,
  personaId,
  indexStatus,
  version,
  publishedIndexAttemptId,
  publishedIndexVersion,
  createdAt,
  updatedAt,
}: DocumentRecord) {
  return {
    id,
    projectId,
    title,
    content,
    docType,
    personaId,
    indexStatus,
    version,
    publishedIndexAttemptId: publishedIndexAttemptId ?? null,
    publishedIndexVersion: publishedIndexVersion ?? null,
    createdAt,
    updatedAt,
  };
}

function documentIds(input: unknown): string[] {
  if (
    !Array.isArray(input) ||
    !input.every((value): value is string => typeof value === 'string')
  ) {
    throw new BadRequestException('documentIds 必须是字符串数组');
  }
  return input;
}

function indexAssignment(
  projectId: unknown,
  version: unknown,
  attemptId: unknown
): DocumentIndexAssignment {
  if (
    typeof projectId !== 'string' ||
    !projectId.trim() ||
    typeof attemptId !== 'string' ||
    !attemptId.trim() ||
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 1
  ) {
    throw new BadRequestException('需要有效的 projectId、version 和 attemptId');
  }
  return { projectId, version, attemptId };
}

function validChunk(input: unknown): input is IndexedChunkInput {
  if (!input || typeof input !== 'object') return false;
  const { id, content, embedding, metadata } = input as Record<string, unknown>;
  return (
    typeof id === 'string' &&
    !!id.trim() &&
    typeof content === 'string' &&
    (embedding === undefined ||
      (Array.isArray(embedding) && embedding.every((value) => Number.isFinite(value)))) &&
    (metadata === undefined ||
      (metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata)))
  );
}

@Controller()
export class DocumentsController {
  constructor(private readonly documentsService: DocumentsService) {}

  @Get('api/projects/:projectId/documents')
  @UseGuards(JwtAuthGuard)
  findAll(@Param('projectId') projectId: string, @Req() request: DocumentUserRequest) {
    return this.documentsService.withProjectUserAccess(
      projectId,
      userId(request),
      false,
      async () => (await this.documentsService.readProjectDocuments(projectId)).map(publicDocument)
    );
  }

  @Post('api/projects/:projectId/documents')
  @UseGuards(JwtAuthGuard)
  async create(
    @Param('projectId') projectId: string,
    @Body() data: { title: string; content: string; docType?: string; personaId?: string | null },
    @Req() request: DocumentUserRequest
  ) {
    return this.documentsService.withProjectUserAccess(projectId, userId(request), true, async () =>
      publicDocument(await this.documentsService.create(projectId, data))
    );
  }

  @Post('api/documents/batch-get')
  @UseGuards(JwtAuthGuard)
  batchGet(
    @Body() body: { projectId?: string; documentIds?: unknown },
    @Req() request: DocumentUserRequest
  ) {
    const projectId = body?.projectId;
    if (typeof projectId !== 'string' || !projectId.trim()) {
      throw new BadRequestException('projectId 不能为空');
    }
    return this.documentsService.withProjectUserAccess(
      projectId,
      userId(request),
      false,
      async () => ({
        documents: await this.documentsService.batchGet(projectId, documentIds(body.documentIds)),
      })
    );
  }

  @Get('api/internal/projects/:projectId/documents/published-index')
  @UseGuards(RagDocumentReadGuard)
  getPublishedIndex(@Param('projectId') projectId: string, @Req() request: DocumentReadRequest) {
    return this.withRagAccess(projectId, request, () =>
      this.documentsService.readPublishedIndex(projectId)
    );
  }

  @Post('api/internal/projects/:projectId/documents/batch-get')
  @UseGuards(RagDocumentReadGuard)
  ragBatchGet(
    @Param('projectId') projectId: string,
    @Body() body: { documentIds?: unknown },
    @Req() request: DocumentReadRequest
  ) {
    return this.withRagAccess(projectId, request, async () => ({
      documents: await this.documentsService.batchGet(projectId, documentIds(body?.documentIds)),
    }));
  }

  @Get('api/documents/:id')
  @UseGuards(JwtAuthGuard)
  findOne(@Param('id') id: string, @Req() request: DocumentUserRequest) {
    return this.documentsService.withDocumentUserAccess(id, userId(request), false, async () =>
      publicDocument(await this.documentsService.readDocument(id))
    );
  }

  @Put('api/documents/:id')
  @UseGuards(JwtAuthGuard)
  async update(
    @Param('id') id: string,
    @Body() data: { title?: string; content?: string; docType?: string; personaId?: string | null },
    @Req() request: DocumentUserRequest
  ) {
    return this.documentsService.withDocumentUserAccess(id, userId(request), true, async () =>
      publicDocument(await this.documentsService.update(id, data))
    );
  }

  @Delete('api/documents/:id')
  @UseGuards(JwtAuthGuard)
  remove(@Param('id') id: string, @Req() request: DocumentUserRequest) {
    return this.documentsService.withDocumentUserAccess(id, userId(request), true, () =>
      this.documentsService.remove(id)
    );
  }

  @Post('api/documents/:id/reindex')
  @UseGuards(JwtAuthGuard)
  reindex(@Param('id') id: string, @Req() request: DocumentUserRequest) {
    return this.documentsService.withDocumentUserAccess(id, userId(request), true, () =>
      this.documentsService.reindex(id)
    );
  }

  @Get('api/internal/documents/:id/ingestion-source')
  @UseGuards(WorkerDocumentGuard)
  ingestionSource(
    @Param('id') id: string,
    @Query('projectId') projectId: unknown,
    @Query('version') version: unknown,
    @Query('attemptId') attemptId: unknown
  ) {
    const parsedVersion =
      typeof version === 'string' && /^[1-9]\d*$/.test(version) ? Number(version) : undefined;
    return this.documentsService.readIndexSource(
      id,
      indexAssignment(projectId, parsedVersion, attemptId)
    );
  }

  @Post('api/internal/projects/:projectId/documents/retained-index-attempts')
  @UseGuards(WorkerDocumentGuard)
  @HttpCode(200)
  retainedIndexAttempts(
    @Param('projectId') projectId: string,
    @Body() body: { documentIds?: unknown }
  ) {
    const ids = documentIds(body?.documentIds);
    if (!ids.length || ids.length > 128 || ids.some((id) => !id.trim() || id !== id.trim())) {
      throw new BadRequestException('需要 1 至 128 个有效的文档标识');
    }
    return this.documentsService.readRetainedIndexAttempts(projectId, ids);
  }

  @Put('api/documents/:id/index-result')
  @UseGuards(WorkerDocumentGuard)
  async commitIndexResult(
    @Param('id') id: string,
    @Body()
    payload: {
      projectId?: unknown;
      version?: unknown;
      attemptId?: unknown;
      status?: unknown;
      chunks?: unknown;
      errorMessage?: unknown;
    }
  ) {
    const assignment = indexAssignment(payload?.projectId, payload?.version, payload?.attemptId);
    const { status, chunks, errorMessage } = payload;
    if (
      (status !== 'completed' && status !== 'failed') ||
      (chunks !== undefined && (!Array.isArray(chunks) || !chunks.every(validChunk))) ||
      (errorMessage !== undefined && typeof errorMessage !== 'string')
    ) {
      throw new BadRequestException('无效的索引结果');
    }
    return publicDocument(
      await this.documentsService.commitAssignedIndexResult(id, {
        ...assignment,
        status,
        chunks,
        errorMessage,
      })
    );
  }

  @Get('api/documents/:id/chunks')
  @UseGuards(JwtAuthGuard)
  getChunks(@Param('id') id: string, @Req() request: DocumentUserRequest) {
    return this.documentsService.withDocumentUserAccess(
      id,
      userId(request),
      false,
      async () => (await this.documentsService.readDocumentGraph(id)).chunks
    );
  }

  @Get('api/documents/:id/versions')
  @UseGuards(JwtAuthGuard)
  getVersions(@Param('id') id: string, @Req() request: DocumentUserRequest) {
    return this.documentsService.withDocumentUserAccess(
      id,
      userId(request),
      false,
      async () => (await this.documentsService.readDocumentGraph(id)).versions
    );
  }

  private withRagAccess<T>(projectId: string, request: DocumentReadRequest, action: () => T) {
    if (request.verifiedDocumentProject === projectId) return action();
    return this.documentsService.withProjectUserAccess(projectId, userId(request), false, action);
  }
}
