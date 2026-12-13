import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UseGuards,
  UseInterceptors,
  Request,
  BadRequestException,
  HttpException,
  UnauthorizedException,
} from '@nestjs/common';
import { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import { ProjectsService, type ChapterUpsertPayload } from './projects.service';
import type { SegmentReviewCallbacks } from './chapter-segment-review.repository';
import { ChapterAutoLoopService } from './chapter-auto-loop.service';
import { ProjectAccessInterceptor } from './project-access.interceptor';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { ProjectChapterReviewRule, ProjectContentSafetyRule } from '@aether-quill/config';
import { createSseStreamContext } from '../../common/sse-stream.util';
import {
  assertWorkbenchDraftRequest,
  assertWorkbenchFixSpanRequest,
  assertWorkbenchPlanRequest,
  assertWorkbenchReviewRequest,
} from './chapter-optimize-workbench.util';

interface AuthenticatedRequest extends ExpressRequest {
  user?: { userId: string; email: string; name: string };
}

/** 只有会真正耗时的两个阶段进活动条，同步上下文与整章校验一闪而过，报了反而抖。 */
function resolveAutoLoopProgressMessage(
  stage: string,
  roundIndex?: number,
  windowIndex?: number,
  windowTotal?: number
): string | null {
  const windowLabel =
    (windowTotal ?? 0) > 1 && (windowIndex ?? 0) > 0 ? `第 ${windowIndex}/${windowTotal} 窗` : '';
  const roundLabel = roundIndex ? `第 ${roundIndex} 轮` : '';
  const head = [windowLabel, roundLabel].filter(Boolean).join('');
  if (stage === 'loop_diagnose') {
    return head ? `正在复诊${head}…` : '正在复诊…';
  }
  if (stage === 'loop_segment_rewrite') {
    return windowLabel ? `正在逐段改写${windowLabel}…` : '正在逐段改写…';
  }
  return null;
}

@Controller('api/projects')
@UseInterceptors(ProjectAccessInterceptor)
export class ProjectsController {
  constructor(
    private readonly projectsService: ProjectsService,
    private readonly chapterAutoLoopService: ChapterAutoLoopService
  ) {}

  @UseGuards(JwtAuthGuard)
  @Get()
  findAll(@Request() req: AuthenticatedRequest) {
    return this.projectsService.listAccessibleProjects(this.requireProjectActor(req));
  }

  @UseGuards(JwtAuthGuard)
  @Header('Cache-Control', 'no-store')
  @Get(':id/author-operations/:operationId/usage')
  getAuthorOperationUsage(
    @Param('id') id: string,
    @Param('operationId') operationId: string,
    @Request() req: AuthenticatedRequest
  ) {
    if (!req.user?.userId) throw new Error('User not authenticated');
    return this.projectsService.getAuthorOperationUsage(id, operationId, req.user.userId);
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/token-usage')
  getProjectTokenUsage(
    @Param('id') id: string,
    @Query('page') page: string,
    @Query('cutoff') cutoff: string,
    @Request() req: AuthenticatedRequest
  ) {
    if (!req.user?.userId) throw new Error('User not authenticated');
    return this.projectsService.getProjectTokenUsage(id, req.user.userId, page, cutoff);
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id')
  findOne(@Param('id') id: string, @Request() req: AuthenticatedRequest) {
    return this.projectsService.findOne(id, this.requireProjectActor(req));
  }

  @UseGuards(JwtAuthGuard)
  @Delete(':id')
  async remove(@Param('id') id: string, @Request() req: AuthenticatedRequest) {
    const userId = req.user?.userId;
    if (!userId) {
      throw new UnauthorizedException();
    }
    return this.projectsService.remove(id, userId);
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/workspace')
  getWorkspace(@Param('id') id: string, @Request() req: AuthenticatedRequest) {
    return this.projectsService.getWorkspaceWithStructuredTasks(id, this.requireProjectActor(req));
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/export')
  getExportBundle(@Param('id') id: string, @Request() req: AuthenticatedRequest) {
    const userId = req.user?.userId;
    return this.projectsService.getExportBundle(id, userId);
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/stats')
  getProjectStats(@Param('id') id: string, @Request() req: AuthenticatedRequest) {
    const userId = req.user?.userId;
    return this.projectsService.getProjectStats(id, userId);
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/write-context-readiness')
  getWriteContextReadiness(
    @Param('id') id: string,
    @Query('chapterNo') chapterNo: string,
    @Request() req: AuthenticatedRequest
  ) {
    const userId = req.user?.userId;
    return this.projectsService.getWriteContextReadiness(id, Number(chapterNo), userId);
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/settings')
  getSettings(@Param('id') id: string, @Request() req: AuthenticatedRequest) {
    return this.projectsService.getCommittedSettings(id, this.requireProjectActor(req));
  }

  @UseGuards(JwtAuthGuard)
  @Put(':id/settings')
  updateSettings(
    @Param('id') id: string,
    @Body()
    data: {
      systemPromptText?: string;
      activePersonaId?: string | null;
      chapterSummaryPromptCount?: number;
      chapterSummaryMemoryCount?: number;
      priorChapterTailChars?: number;
      contextExcerptMaxChars?: number;
      outlineMaxChars?: number;
      personaProfileMaxChars?: number;
      relationMemoMaxChars?: number;
      generationTemperature?: number;
      updatePersonaOnSave?: boolean;
      generateRelationEventsOnSave?: boolean;
      parseStructuredInfoOnSave?: boolean;
      chapterOptimizeSegmentCharSize?: number;
      contentSafetyScanEnabled?: boolean;
      contentSafetyCustomRules?: ProjectContentSafetyRule[];
      chapterReviewRules?: ProjectChapterReviewRule[];
      chapterReviewRulesAppend?: ProjectChapterReviewRule;
      generationWritingModel?: string | null;
      generationUtilityModel?: string | null;
      writingGenerationTemperature?: number | null;
    },
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.updateSettings(id, data, this.requireProjectActor(req));
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/personas')
  getPersonas(@Param('id') id: string, @Request() req: AuthenticatedRequest) {
    return this.projectsService.getCommittedPersonas(id, this.requireProjectActor(req));
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/personas')
  createPersona(
    @Param('id') id: string,
    @Body()
    data: {
      name: string;
      profile: string;
      state?: string;
    },
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.createPersona(id, data, this.requireProjectActor(req));
  }

  @UseGuards(JwtAuthGuard)
  @Put(':id/personas/:personaId')
  updatePersona(
    @Param('id') id: string,
    @Param('personaId') personaId: string,
    @Body()
    data: {
      name?: string;
      profile?: string;
      state?: string;
    },
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.updatePersona(id, personaId, data, this.requireProjectActor(req));
  }

  @UseGuards(JwtAuthGuard)
  @Delete(':id/personas/:personaId')
  deletePersona(
    @Param('id') id: string,
    @Param('personaId') personaId: string,
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.deletePersona(id, personaId, this.requireProjectActor(req));
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/personas/:personaId/publish')
  publishPersona(
    @Param('id') id: string,
    @Param('personaId') personaId: string,
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.publishPersona(id, personaId, this.requireProjectActor(req));
  }

  @UseGuards(JwtAuthGuard)
  @Header('Cache-Control', 'no-store')
  @Get(':id/knowledge')
  getKnowledge(@Param('id') id: string, @Request() req: AuthenticatedRequest) {
    return this.projectsService.getKnowledgeWithStructuredTasks(id, this.requireProjectActor(req));
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/knowledge/chapters/:chapterNo/versions')
  listChapterVersions(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.listChapterVersions(id, Number(chapterNo), req.user?.userId);
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/knowledge/chapters/:chapterNo/versions/:versionId')
  getChapterVersion(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Param('versionId') versionId: string,
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.getChapterVersion(
      id,
      Number(chapterNo),
      versionId,
      req.user?.userId
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/:chapterNo/versions/:versionId/restore')
  restoreChapterVersion(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Param('versionId') versionId: string,
    @Body() data: { expectedEditBasis: { title: string; contentHash: string; chapterId?: string } },
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.restoreChapterVersion(
      id,
      Number(chapterNo),
      versionId,
      data?.expectedEditBasis,
      this.requireProjectActor(req)
    );
  }

  @UseGuards(JwtAuthGuard)
  @Put(':id/knowledge/outline')
  async updateOutline(
    @Param('id') id: string,
    @Body() data: { outlineSummary: string },
    @Request() req: AuthenticatedRequest
  ) {
    const userId = this.requireProjectActor(req);
    return this.projectsService.updateOutline(id, data, userId);
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/summarize')
  createBatchChapterSummaryJob(
    @Param('id') id: string,
    @Body() data: { chapterNos?: number[] } = {},
    @Request() req: AuthenticatedRequest
  ) {
    const userId = this.requireProjectActor(req);
    return this.projectsService.createBatchChapterSummaryJob(id, data, userId);
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/rebuild-summary-memory')
  rebuildChapterSummaryMemory(
    @Param('id') id: string,
    @Body() data: { chapterNos?: number[]; source?: 'existing' | 'content_fallback' } = {},
    @Request() req: AuthenticatedRequest
  ) {
    const userId = this.requireProjectActor(req);
    return this.projectsService.rebuildChapterSummaryMemory(id, data, userId);
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/:chapterNo/summarize')
  createSingleChapterSummaryJob(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body()
    data: {
      confirmReplace?: boolean;
      expectedVersion?: string;
      expectedChapterUpdatedAt?: string;
    } = {},
    @Request() req: AuthenticatedRequest
  ) {
    const userId = this.requireProjectActor(req);
    return this.projectsService.createSingleChapterSummaryJob(id, Number(chapterNo), userId, {
      confirmReplace: data?.confirmReplace === true,
      expectedVersion: data?.expectedVersion,
      expectedChapterUpdatedAt: data?.expectedChapterUpdatedAt,
    });
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/knowledge/summarize/:jobId')
  getSummaryJob(
    @Param('id') id: string,
    @Param('jobId') jobId: string,
    @Request() req: AuthenticatedRequest
  ) {
    const userId = this.requireProjectActor(req);
    return this.projectsService.getSummaryJob(id, jobId, userId);
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/:chapterNo/structured-info/parse')
  parseChapterStructuredInfo(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body()
    data: {
      mode: 'workbench' | 'chapter';
      goal?: string;
      pov?: string;
      mustInclude?: string[];
      avoid?: string[];
    },
    @Request() req: AuthenticatedRequest
  ) {
    const userId = this.requireProjectActor(req);
    return this.projectsService.parseChapterStructuredInfo(id, Number(chapterNo), data, userId);
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/:chapterNo/relation-events/generate')
  generateChapterRelationEvents(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Request() req: AuthenticatedRequest
  ) {
    const userId = this.requireProjectActor(req);
    return this.projectsService.generateChapterRelationEvents(id, Number(chapterNo), userId);
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/:chapterNo/optimize/plan')
  async optimizeChapterPlan(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body()
    data: {
      instruction?: string;
      appearingCharacters?: string[];
      selectedEventIds?: string[];
      existingSegmentDiagnoses?: string[];
      resumeFromSegmentIndex?: number;
      currentPlanText?: string;
      revisionFeedback?: string;
    },
    @Request() req: AuthenticatedRequest,
    @Res() res: ExpressResponse
  ) {
    const userId = req.user?.userId;
    const sse = createSseStreamContext(req, res);
    const writeEvent = (payload: Record<string, unknown>) => {
      if (sse.isAborted()) {
        return false;
      }
      return sse.writeEvent(payload);
    };

    try {
      await this.projectsService.optimizeChapterPlanStream(id, Number(chapterNo), data, userId, {
        onStart: ({
          traceId,
          chapterNo: currentChapterNo,
          planId,
          basis,
          optimizationMode,
          segmentTotal,
          strategyLabel,
          inputChapterChars,
        }) => {
          writeEvent({
            event: 'start',
            traceId,
            chapterNo: currentChapterNo,
            planId,
            basis,
            optimizationMode,
            segmentTotal,
            strategyLabel,
            inputChapterChars,
          });
        },
        onStage: ({ stage, segmentIndex, segmentTotal, retryCount }) => {
          writeEvent({ event: 'stage', stage, segmentIndex, segmentTotal, retryCount });
        },
        onContent: (text) => {
          writeEvent({ event: 'content', data: text.replace(/\n/g, '\\n') });
        },
        onEnd: (event) => {
          writeEvent({ event: 'end', ...event });
        },
        onError: (message, recovery) => {
          writeEvent({
            event: 'error',
            data: message,
            failedSegmentIndex: recovery?.failedSegmentIndex,
            segmentTotal: recovery?.segmentTotal,
            segmentDiagnoses: recovery?.segmentDiagnoses,
            retryable: recovery?.retryable,
          });
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : '生成文笔优化方案失败';
      writeEvent({ event: 'error', data: message });
    } finally {
      res.end();
    }
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/knowledge/chapters/:chapterNo/optimize/segment-review')
  async getSegmentReview(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Request() req: AuthenticatedRequest,
    @Query('expectedChapterId') expectedChapterId?: string
  ) {
    if (!req.user?.userId) throw new BadRequestException('缺少作者身份');
    return this.projectsService.getSegmentReview(
      id,
      Number(chapterNo),
      req.user.userId,
      expectedChapterId
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/:chapterNo/optimize/segment-review')
  async segmentReview(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body()
    data: {
      action?: string;
      instruction?: string;
      sessionId?: string;
      text?: string;
      expectedIndex?: number;
      changes?: import('./direct-rewrite-continuity-state').ContinuityStateChange[];
      stateUnknown?: boolean;
      revision?: number;
      clientRequestId?: string;
      startRequestId?: string;
      appearingCharacters?: string[];
      selectedEventIds?: string[];
    },
    @Request() req: AuthenticatedRequest,
    callbacks?: SegmentReviewCallbacks,
    @Query('expectedChapterId') expectedChapterId?: string
  ) {
    const userId = req.user?.userId;
    if (!userId) throw new BadRequestException('缺少作者身份');
    if (data.action === 'cancel-start') {
      if (typeof data.startRequestId !== 'string' || !data.startRequestId.trim())
        throw new BadRequestException('缺少逐段改写启动标识');
      return this.projectsService.cancelSegmentReviewStart(
        id,
        Number(chapterNo),
        data.startRequestId,
        userId,
        expectedChapterId
      );
    }
    if (
      !data.clientRequestId?.trim() ||
      (data.action !== 'start' && !Number.isInteger(data.revision))
    )
      throw new BadRequestException('缺少操作标识或会话版本');
    if (data.action === 'start') {
      return this.projectsService.startSegmentReview(
        id,
        Number(chapterNo),
        data.instruction ?? '',
        userId,
        data.appearingCharacters,
        data.selectedEventIds,
        data.clientRequestId,
        callbacks,
        expectedChapterId
      );
    }
    if (expectedChapterId !== undefined) {
      await this.projectsService.assertSegmentReviewChapterIdentity(
        id,
        Number(chapterNo),
        userId,
        expectedChapterId
      );
    }
    if (data.action === 'rewrite' && data.sessionId && Number.isInteger(data.expectedIndex)) {
      return this.projectsService.rewriteSegmentReview(
        id,
        Number(chapterNo),
        data.sessionId,
        data.expectedIndex!,
        userId,
        data.revision,
        data.clientRequestId,
        callbacks
      );
    }
    if (
      data.action === 'continue' &&
      data.sessionId &&
      typeof data.text === 'string' &&
      Number.isInteger(data.expectedIndex)
    ) {
      return this.projectsService.confirmSegmentReview(
        id,
        Number(chapterNo),
        data.sessionId,
        data.text,
        data.expectedIndex!,
        userId,
        data.changes,
        data.stateUnknown === true,
        data.revision,
        data.clientRequestId,
        callbacks
      );
    }
    if (data.action === 'cancel' && data.sessionId && Number.isInteger(data.revision)) {
      return this.projectsService.cancelSegmentReview(
        id,
        Number(chapterNo),
        data.sessionId,
        data.revision!,
        userId,
        data.clientRequestId
      );
    }
    if (data.action === 'apply' && data.sessionId && Number.isInteger(data.revision)) {
      return this.projectsService.applySegmentReview(
        id,
        Number(chapterNo),
        data.sessionId,
        data.revision!,
        data.clientRequestId,
        userId,
        data.text
      );
    }
    if (data.action === 'retry' && data.sessionId && Number.isInteger(data.revision)) {
      return this.projectsService.retrySegmentReview(
        id,
        Number(chapterNo),
        data.sessionId,
        data.revision!,
        userId,
        data.clientRequestId
      );
    }
    throw new BadRequestException('无效的逐段改写请求');
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/:chapterNo/optimize/segment-review/stream')
  async segmentReviewStream(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body() data: Parameters<ProjectsController['segmentReview']>[2],
    @Request() req: AuthenticatedRequest,
    @Res() res: ExpressResponse,
    @Query('expectedChapterId') expectedChapterId?: string
  ) {
    const sse = createSseStreamContext(req, res);
    try {
      if (!['start', 'continue', 'rewrite'].includes(data.action ?? ''))
        throw new BadRequestException('无效的流式逐段改写请求');
      const result = await this.segmentReview(
        id,
        chapterNo,
        data,
        req,
        {
          onSegmentStart: (info) => {
            sse.writeEvent({ event: 'segment_start', ...info });
          },
          onContent: (chunk) => {
            sse.writeEvent({ event: 'content', data: chunk });
          },
          onStage: (stage) => {
            sse.writeEvent({ event: 'stage', stage });
          },
        },
        expectedChapterId
      );
      if ('status' in result && (result.status === 'generating' || result.status === 'failed'))
        throw new BadRequestException('会话尚未生成完成，请重新读取状态');
      sse.writeEvent({ event: 'end', data: result });
    } catch (error) {
      sse.writeEvent({
        event: 'error',
        data: error instanceof Error ? error.message : '逐段改写失败',
        ...(error instanceof HttpException ? { status: error.getStatus() } : {}),
      });
    } finally {
      sse.end();
    }
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/:chapterNo/optimize/draft')
  async optimizeChapterDraft(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body()
    data: {
      instruction?: string;
      planText?: string;
      planId?: string;
      rewriteMode?: string;
      appearingCharacters?: string[];
      selectedEventIds?: string[];
      segmentDiagnoses?: string[];
      sourceText?: string;
      reviewGaps?: string;
    },
    @Request() req: AuthenticatedRequest,
    @Res() res: ExpressResponse
  ) {
    const userId = req.user?.userId;
    const sse = createSseStreamContext(req, res);
    const writeEvent = (payload: Record<string, unknown>) => {
      if (sse.isAborted()) {
        return false;
      }
      return sse.writeEvent(payload);
    };

    try {
      await this.projectsService.optimizeChapterDraftStream(
        id,
        Number(chapterNo),
        data,
        userId,
        {
          onStart: ({
            traceId,
            chapterNo: currentChapterNo,
            optimizationMode,
            segmentTotal,
            strategyLabel,
          }) => {
            writeEvent({
              event: 'start',
              traceId,
              chapterNo: currentChapterNo,
              optimizationMode,
              segmentTotal,
              strategyLabel,
            });
          },
          onStage: ({ stage, segmentIndex, segmentTotal, message }) => {
            writeEvent({ event: 'stage', stage, segmentIndex, segmentTotal });
            if (stage === 'content_safety_scan' || stage === 'content_safety_rewrite') {
              writeEvent({
                event: 'progress',
                taskKey: 'chapter.optimize.draft',
                stage,
                message:
                  message ??
                  (stage === 'content_safety_rewrite'
                    ? '正在批量重写命中句子…'
                    : '正在执行内容安全扫描…'),
              });
            }
          },
          onContent: (text) => {
            writeEvent({ event: 'content', data: text.replace(/\n/g, '\\n') });
          },
          onContentReplace: (text) => {
            writeEvent({ event: 'content_replace', data: text.replace(/\n/g, '\\n') });
          },
          onEnd: (event) => {
            writeEvent({ event: 'end', ...event });
          },
          onError: (message, _recovery, operationUsage) => {
            writeEvent({ event: 'error', data: message, operationUsage });
          },
          onSegmentStart: ({ segmentIndex, totalSegments }) => {
            writeEvent({
              event: 'segment_start',
              data: JSON.stringify({ segmentIndex, totalSegments }),
            });
          },
        },
        sse.abortSignal
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : '文笔优化正文生成失败';
      writeEvent({ event: 'error', data: message });
    } finally {
      res.end();
    }
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/:chapterNo/optimize/workbench/plan')
  async optimizeChapterWorkbenchPlan(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body()
    data: {
      instruction?: string;
      profile?: string;
      startOffset?: number;
      endOffset?: number;
      baseUpdatedAt?: string;
      sourceText?: string;
      appearingCharacters?: string[];
      operationId?: string;
    },
    @Request() req: AuthenticatedRequest,
    @Res() res: ExpressResponse
  ) {
    try {
      assertWorkbenchPlanRequest(data);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : '请求无效');
    }

    const userId = req.user?.userId;
    const sse = createSseStreamContext(req, res);
    const writeEvent = (payload: Record<string, unknown>) => {
      if (sse.isAborted()) {
        return false;
      }
      return sse.writeEvent(payload);
    };

    try {
      await this.projectsService.optimizeChapterWorkbenchPlanStream(
        id,
        Number(chapterNo),
        data,
        userId,
        {
          onStart: ({ traceId, chapterNo: currentChapterNo }) => {
            writeEvent({ event: 'start', traceId, chapterNo: currentChapterNo });
          },
          onStage: ({ stage }) => {
            writeEvent({ event: 'stage', stage });
          },
          onContent: (text) => {
            writeEvent({ event: 'content', data: text.replace(/\n/g, '\\n') });
          },
          onEnd: (event) => {
            writeEvent({ event: 'end', ...event });
          },
          onError: (message) => {
            writeEvent({ event: 'error', data: message });
          },
        },
        sse.abortSignal
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : '按场创编方案生成失败';
      writeEvent({ event: 'error', data: message });
    } finally {
      res.end();
    }
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/:chapterNo/optimize/workbench/draft')
  async optimizeChapterWorkbenchDraft(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body()
    data: {
      instruction?: string;
      profile?: string;
      startOffset?: number;
      endOffset?: number;
      baseUpdatedAt?: string;
      sourceText?: string;
      appearingCharacters?: string[];
      operationId?: string;
      mode?: string;
      planText?: string;
    },
    @Request() req: AuthenticatedRequest,
    @Res() res: ExpressResponse
  ) {
    try {
      assertWorkbenchDraftRequest(data);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : '请求无效');
    }

    const userId = req.user?.userId;
    const sse = createSseStreamContext(req, res);
    const writeEvent = (payload: Record<string, unknown>) => {
      if (sse.isAborted()) {
        return false;
      }
      return sse.writeEvent(payload);
    };

    try {
      await this.projectsService.optimizeChapterWorkbenchDraftStream(
        id,
        Number(chapterNo),
        data,
        userId,
        {
          onStart: ({
            traceId,
            chapterNo: currentChapterNo,
            optimizationMode,
            segmentTotal,
            strategyLabel,
          }) => {
            writeEvent({
              event: 'start',
              traceId,
              chapterNo: currentChapterNo,
              optimizationMode,
              segmentTotal,
              strategyLabel,
            });
          },
          onStage: ({ stage, segmentIndex, segmentTotal }) => {
            writeEvent({ event: 'stage', stage, segmentIndex, segmentTotal });
          },
          onContent: (text) => {
            writeEvent({ event: 'content', data: text.replace(/\n/g, '\\n') });
          },
          onEnd: (event) => {
            writeEvent({ event: 'end', ...event });
          },
          onError: (message) => {
            writeEvent({ event: 'error', data: message });
          },
        },
        sse.abortSignal
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : '按场成稿生成失败';
      writeEvent({ event: 'error', data: message });
    } finally {
      res.end();
    }
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/:chapterNo/optimize/workbench/review')
  async optimizeChapterWorkbenchReview(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body()
    data: {
      instruction?: string;
      profile?: string;
      rangeText?: string;
      appearingCharacters?: string[];
      operationId?: string;
    },
    @Request() req: AuthenticatedRequest
  ) {
    try {
      assertWorkbenchReviewRequest(data);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : '请求无效');
    }
    return this.projectsService.optimizeChapterWorkbenchReview(
      id,
      Number(chapterNo),
      data,
      req.user?.userId
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/:chapterNo/optimize/ai-review')
  async optimizeChapterAiReview(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body()
    data: {
      draftText?: string;
      appearingCharacters?: string[];
    },
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.optimizeChapterAiReview(
      id,
      Number(chapterNo),
      data,
      req.user?.userId
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/:chapterNo/optimize/ai-review/fix')
  async optimizeChapterAiReviewFix(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body()
    data: {
      draftText?: string;
      rulesVersion?: string;
      items?: Array<{
        findingId: string;
        ruleId: string;
        quote: string;
        startOffset: number;
        endOffset: number;
        reason?: string;
        instruction?: string;
      }>;
    },
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.optimizeChapterAiReviewFix(
      id,
      Number(chapterNo),
      data,
      req.user?.userId
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/:chapterNo/optimize/workbench/fix-span')
  async optimizeChapterWorkbenchFixSpan(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body()
    data: {
      spanText?: string;
      instruction?: string;
      profile?: string;
      beforeContext?: string;
      afterContext?: string;
      appearingCharacters?: string[];
      operationId?: string;
    },
    @Request() req: AuthenticatedRequest,
    @Res() res: ExpressResponse
  ) {
    try {
      assertWorkbenchFixSpanRequest(data);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : '请求无效');
    }

    const userId = req.user?.userId;
    const sse = createSseStreamContext(req, res);
    const writeEvent = (payload: Record<string, unknown>) => {
      if (sse.isAborted()) {
        return false;
      }
      return sse.writeEvent(payload);
    };

    try {
      await this.projectsService.optimizeChapterWorkbenchFixSpanStream(
        id,
        Number(chapterNo),
        data,
        userId,
        {
          onStart: ({ traceId, chapterNo: currentChapterNo }) => {
            writeEvent({ event: 'start', traceId, chapterNo: currentChapterNo });
          },
          onStage: ({ stage }) => {
            writeEvent({ event: 'stage', stage });
          },
          onContent: (text) => {
            writeEvent({ event: 'content', data: text.replace(/\n/g, '\\n') });
          },
          onEnd: (event) => {
            writeEvent({ event: 'end', ...event });
          },
          onError: (message) => {
            writeEvent({ event: 'error', data: message });
          },
        },
        sse.abortSignal
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : '点句修复失败';
      writeEvent({ event: 'error', data: message });
    } finally {
      res.end();
    }
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/:chapterNo/optimize/review')
  async optimizeChapterReview(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body()
    data: {
      instruction?: string;
      planText?: string;
      draftText?: string;
      planId?: string;
      appearingCharacters?: string[];
      selectedEventIds?: string[];
    },
    @Request() req: AuthenticatedRequest,
    @Res() res: ExpressResponse
  ) {
    const userId = req.user?.userId;
    const sse = createSseStreamContext(req, res);
    const writeEvent = (payload: Record<string, unknown>) => {
      if (sse.isAborted()) {
        return false;
      }
      return sse.writeEvent(payload);
    };

    try {
      await this.projectsService.optimizeChapterReviewStream(id, Number(chapterNo), data, userId, {
        onStart: ({ traceId, chapterNo: currentChapterNo }) => {
          writeEvent({ event: 'start', traceId, chapterNo: currentChapterNo });
        },
        onStage: ({ stage }) => {
          writeEvent({ event: 'stage', stage });
        },
        onContent: (text) => {
          writeEvent({ event: 'content', data: text.replace(/\n/g, '\\n') });
        },
        onEnd: (event) => {
          writeEvent({ event: 'end', ...event });
        },
        onError: (message) => {
          writeEvent({ event: 'error', data: message });
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : '冻结验收失败';
      writeEvent({ event: 'error', data: message });
    } finally {
      res.end();
    }
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/:chapterNo/optimize/continuity-review')
  async optimizeChapterContinuityReview(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body()
    data: {
      planText?: string;
      draftText?: string;
      planId?: string;
      appearingCharacters?: string[];
      selectedEventIds?: string[];
    },
    @Request() req: AuthenticatedRequest,
    @Res() res: ExpressResponse
  ) {
    const userId = req.user?.userId;
    const sse = createSseStreamContext(req, res);
    const writeEvent = (payload: Record<string, unknown>) => {
      if (sse.isAborted()) {
        return false;
      }
      return sse.writeEvent(payload);
    };

    try {
      await this.projectsService.optimizeChapterContinuityReviewStream(
        id,
        Number(chapterNo),
        data,
        userId,
        {
          onStart: ({ traceId, chapterNo: currentChapterNo }) => {
            writeEvent({ event: 'start', traceId, chapterNo: currentChapterNo });
          },
          onStage: ({ stage }) => {
            writeEvent({ event: 'stage', stage });
          },
          onContent: (text) => {
            writeEvent({ event: 'content', data: text.replace(/\n/g, '\\n') });
          },
          onEnd: (event) => {
            writeEvent({ event: 'end', ...event });
          },
          onError: (message) => {
            writeEvent({ event: 'error', data: message });
          },
        }
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : '连续性自检失败';
      writeEvent({ event: 'error', data: message });
    } finally {
      res.end();
    }
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/:chapterNo/optimize/apply')
  applyChapterOptimization(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body()
    data: {
      draftText?: string;
      expectedChapterUpdatedAt?: string;
      planId?: string;
      preserveSummary?: boolean;
    },
    @Request() req: AuthenticatedRequest
  ) {
    const userId = this.requireProjectActor(req);
    return this.projectsService.applyChapterOptimization(id, Number(chapterNo), data, userId);
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/knowledge/chapters/:chapterNo/optimize/auto-loop/session')
  getChapterAutoLoopSession(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Request() req: AuthenticatedRequest
  ) {
    const userId = req.user?.userId;
    return this.chapterAutoLoopService.getSession(id, Number(chapterNo), userId);
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/knowledge/chapters/:chapterNo/optimize/auto-loop/prompt-lab/calls/:callId')
  getAutoLoopPromptLabCall(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Param('callId') callId: string,
    @Request() req: AuthenticatedRequest
  ) {
    return this.chapterAutoLoopService.getPromptLabCall(
      id,
      Number(chapterNo),
      callId,
      req.user?.userId
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/:chapterNo/optimize/auto-loop/prompt-lab/replay')
  replayAutoLoopPromptLab(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body() body: { callId?: string; taskPromptText?: string; projectSystemPromptText?: string },
    @Request() req: AuthenticatedRequest
  ) {
    return this.chapterAutoLoopService.replayPromptLab(
      id,
      Number(chapterNo),
      body.callId ?? '',
      body.taskPromptText ?? '',
      req.user?.userId,
      body.projectSystemPromptText
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/:chapterNo/optimize/auto-loop/prompt-lab/advise')
  adviseAutoLoopPromptLab(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body()
    body: {
      callId?: string;
      taskPromptText?: string;
      projectSystemText?: string;
      message?: string;
      latestReplayOutput?: string;
      history?: Array<{ role: 'user' | 'assistant'; content: string }>;
    },
    @Request() req: AuthenticatedRequest
  ) {
    return this.chapterAutoLoopService.advisePromptLab(
      id,
      Number(chapterNo),
      {
        callId: body.callId ?? '',
        taskPromptText: body.taskPromptText ?? '',
        projectSystemText: body.projectSystemText,
        message: body.message ?? '',
        latestReplayOutput: body.latestReplayOutput,
        history: body.history,
      },
      req.user?.userId
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/:chapterNo/optimize/auto-loop')
  async runChapterAutoLoop(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body()
    data: {
      instruction?: string;
      roundBudget?: number;
      appearingCharacters?: string[];
      resume?: boolean;
    },
    @Request() req: AuthenticatedRequest,
    @Res() res: ExpressResponse
  ) {
    const userId = req.user?.userId;
    const sse = createSseStreamContext(req, res);
    const writeEvent = (payload: Record<string, unknown>) => {
      if (sse.isAborted()) {
        return false;
      }
      return sse.writeEvent(payload);
    };

    try {
      await this.chapterAutoLoopService.runStream(
        id,
        Number(chapterNo),
        data,
        userId,
        {
          onStart: (event) => {
            writeEvent({ event: 'start', ...event });
          },
          onStage: ({ stage, roundIndex, windowIndex, windowTotal }) => {
            writeEvent({ event: 'stage', stage, roundIndex, windowIndex, windowTotal });
            const progressMessage = resolveAutoLoopProgressMessage(
              stage,
              roundIndex,
              windowIndex,
              windowTotal
            );
            if (progressMessage) {
              writeEvent({
                event: 'progress',
                taskKey: 'chapter.optimize.auto-loop',
                stage,
                message: progressMessage,
              });
            }
          },
          onEngineEvent: (event) => {
            switch (event.type) {
              case 'window_start':
                writeEvent({
                  event: 'loop_window_start',
                  windowIndex: event.windowIndex,
                  windowTotal: event.windowTotal,
                });
                break;
              case 'round_start':
                writeEvent({
                  event: 'loop_round_start',
                  roundIndex: event.roundIndex,
                  roundBudget: event.roundBudget,
                  paragraphCount: event.paragraphCount,
                  windowIndex: event.windowIndex,
                  windowTotal: event.windowTotal,
                });
                break;
              case 'plan_items':
                writeEvent({
                  event: 'loop_plan_items',
                  roundIndex: event.roundIndex,
                  items: event.items,
                  targetCount: event.targetCount,
                  unlocatableCount: event.unlocatableCount,
                  deferredCount: event.deferredCount,
                  discardedCount: event.discardedCount,
                  windowIndex: event.windowIndex,
                  windowTotal: event.windowTotal,
                });
                break;
              case 'segment_start':
                writeEvent({
                  event: 'stage',
                  stage: 'loop_segment_rewrite',
                  roundIndex: event.roundIndex,
                  paragraphIndex: event.paragraphIndex,
                  segmentIndex: event.segmentIndex,
                  segmentTotal: event.segmentTotal,
                  windowIndex: event.windowIndex,
                  windowTotal: event.windowTotal,
                });
                break;
              case 'item_status':
                writeEvent({
                  event: 'loop_item_status',
                  roundIndex: event.roundIndex,
                  item: event.item,
                  windowIndex: event.windowIndex,
                  windowTotal: event.windowTotal,
                });
                break;
              case 'round_end':
                writeEvent({
                  event: 'loop_round_end',
                  roundIndex: event.roundIndex,
                  round: event.round,
                  windowIndex: event.windowIndex,
                  windowTotal: event.windowTotal,
                });
                break;
            }
          },
          onPromptLabCall: (call) => {
            writeEvent({ event: 'loop_prompt_lab_call', call });
          },
          onEnd: (event) => {
            writeEvent({ event: 'end', ...event });
          },
          onError: (message) => {
            writeEvent({ event: 'error', data: message });
          },
        },
        () => sse.isAborted(),
        sse.abortSignal
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : '章节自动优化失败';
      writeEvent({ event: 'error', data: message });
    } finally {
      res.end();
    }
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/knowledge/chapters/export')
  exportChaptersTxt(
    @Param('id') id: string,
    @Query('format') format: string | undefined,
    @Request() req: AuthenticatedRequest,
    @Res() res: ExpressResponse
  ) {
    const userId = req.user?.userId;
    if (format && format !== 'txt') {
      res.status(400).json({ code: 1316, msg: '仅支持 format=txt 导出' });
      return;
    }

    const { filename, body } = this.projectsService.exportProjectChaptersTxt(id, userId);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(body);
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/relation-events')
  getRelationEvents(
    @Param('id') id: string,
    @Query('counterparty') counterparty: string | undefined,
    @Query('chapterNo') chapterNo: string | undefined,
    @Query('keyword') keyword: string | undefined,
    @Query('appearingCharacters') appearingCharacters: string | undefined,
    @Request() req: AuthenticatedRequest
  ) {
    const userId = this.requireProjectActor(req);
    const parsedChapterNo = Number(chapterNo);
    return this.projectsService.getCommittedRelationEvents(
      id,
      {
        counterparty,
        chapterNo:
          Number.isFinite(parsedChapterNo) && parsedChapterNo > 0 ? parsedChapterNo : undefined,
        keyword,
        appearingCharacters: appearingCharacters
          ? appearingCharacters
              .split(',')
              .map((item) => item.trim())
              .filter(Boolean)
          : undefined,
      },
      userId
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/relation-events')
  createRelationEvent(
    @Param('id') id: string,
    @Body()
    data: {
      protagonist?: string;
      counterparty: string;
      actors?: string[];
      summary: string;
      evidenceSnippet?: string;
      chapterNo?: number | null;
    },
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.createRelationEvent(id, data, this.requireProjectActor(req));
  }

  @UseGuards(JwtAuthGuard)
  @Put(':id/relation-events/:eventId')
  updateRelationEvent(
    @Param('id') id: string,
    @Param('eventId') eventId: string,
    @Body()
    data: {
      protagonist?: string;
      counterparty: string;
      actors?: string[];
      summary: string;
      evidenceSnippet?: string;
      chapterNo?: number | null;
    },
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.updateRelationEvent(
      id,
      eventId,
      data,
      this.requireProjectActor(req)
    );
  }

  @UseGuards(JwtAuthGuard)
  @Delete(':id/relation-events/:eventId')
  deleteRelationEvent(
    @Param('id') id: string,
    @Param('eventId') eventId: string,
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.deleteRelationEvent(id, eventId, this.requireProjectActor(req));
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/writing-style-samples')
  listWritingStyleSamples(@Param('id') id: string, @Request() req: AuthenticatedRequest) {
    return this.projectsService.listWritingStyleSamples(id, this.requireProjectActor(req));
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/writing-style-samples')
  createWritingStyleSample(
    @Param('id') id: string,
    @Body()
    data: {
      text: string;
      sceneType: string;
      sourceChapterNo?: number | null;
      label?: string;
    },
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.createWritingStyleSample(id, data, this.requireProjectActor(req));
  }

  @UseGuards(JwtAuthGuard)
  @Patch(':id/writing-style-samples/:sampleId')
  updateWritingStyleSample(
    @Param('id') id: string,
    @Param('sampleId') sampleId: string,
    @Body()
    data: {
      text?: string;
      sceneType?: string;
      sourceChapterNo?: number | null;
      label?: string;
    },
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.updateWritingStyleSample(
      id,
      sampleId,
      data,
      this.requireProjectActor(req)
    );
  }

  @UseGuards(JwtAuthGuard)
  @Delete(':id/writing-style-samples/:sampleId')
  deleteWritingStyleSample(
    @Param('id') id: string,
    @Param('sampleId') sampleId: string,
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.deleteWritingStyleSample(
      id,
      sampleId,
      this.requireProjectActor(req)
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/writing-style-guide')
  getWritingStyleGuide(@Param('id') id: string, @Request() req: AuthenticatedRequest) {
    return this.projectsService.getWritingStyleGuide(id, this.requireProjectActor(req));
  }

  @UseGuards(JwtAuthGuard)
  @Put(':id/writing-style-guide')
  saveWritingStyleGuide(
    @Param('id') id: string,
    @Body() body: unknown,
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.saveWritingStyleGuide(id, body, this.requireProjectActor(req));
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/writing-style-guide/extract')
  extractWritingStyleGuide(
    @Param('id') id: string,
    @Body() body: unknown,
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.extractWritingStyleGuide(id, body, this.requireProjectActor(req));
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters')
  async upsertChapter(
    @Param('id') id: string,
    @Body() data: ChapterUpsertPayload & { createOnly?: boolean; writeSource?: 'accepted-draft' },
    @Request() req: AuthenticatedRequest
  ) {
    const userId = this.requireProjectActor(req);
    return this.projectsService.upsertChapter(id, data, userId, {
      createOnly: data?.createOnly === true,
      ...(data?.writeSource === 'accepted-draft' ? { historySource: 'accepted-draft' } : {}),
    });
  }

  @UseGuards(JwtAuthGuard)
  @Patch(':id/knowledge/chapters/:chapterNo/lock')
  async setChapterLock(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body() body: { isLocked: boolean },
    @Request() req: AuthenticatedRequest
  ) {
    const userId = req.user?.userId;
    return this.projectsService.setChapterLock(id, Number(chapterNo), body?.isLocked, userId);
  }

  @UseGuards(JwtAuthGuard)
  @Put(':id/knowledge/chapters/:chapterNo/after-save')
  async chapterAfterSave(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body()
    body: {
      actions: Array<'persona' | 'relationEvents' | 'structuredInfo'>;
      expectedContentHash?: string;
      expectedChapterId?: string;
      operationId?: string;
    },
    @Request() req: AuthenticatedRequest,
    @Res() res: ExpressResponse
  ) {
    const userId = this.requireProjectActor(req);
    this.projectsService.checkAccess(id, userId, ['owner', 'editor']);
    const sse = createSseStreamContext(req, res);

    try {
      const result = await this.projectsService.runWithAfterSaveUsage(
        id,
        Number(chapterNo),
        body?.operationId,
        () =>
          this.projectsService.executeChapterAfterSave(
            id,
            Number(chapterNo),
            body,
            userId,
            (event) => {
              if (!sse.isAborted()) {
                sse.writeEvent(event as Record<string, unknown>);
              }
            }
          )
      );
      if (!sse.isAborted()) {
        sse.writeEvent({ event: 'done', completed: result.completed });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'after-save failed';
      if (!sse.isAborted()) {
        sse.writeEvent({ event: 'error', message });
      }
    } finally {
      sse.end();
    }
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/insert')
  async insertChapter(
    @Param('id') id: string,
    @Body()
    data: {
      chapterNo: number;
      title: string;
      content: string;
      expectedDirectoryVersion?: string;
    },
    @Request() req: AuthenticatedRequest
  ) {
    const userId = this.requireProjectActor(req);
    return this.projectsService.insertChapter(id, data, userId);
  }

  @UseGuards(JwtAuthGuard)
  @Delete(':id/knowledge/chapters/:chapterNo')
  async deleteChapter(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Query('expectedDirectoryVersion') expectedDirectoryVersion: string | undefined,
    @Query('chapterId') chapterId: string | undefined,
    @Query('expectedChapterUpdatedAt') expectedChapterUpdatedAt: string | undefined,
    @Request() req: AuthenticatedRequest
  ) {
    const userId = this.requireProjectActor(req);
    return this.projectsService.deleteChapter(id, Number(chapterNo), userId, {
      expectedDirectoryVersion,
      chapterId,
      expectedChapterUpdatedAt,
    });
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/renumber')
  renumberChapters(
    @Param('id') id: string,
    @Body() data: { expectedDirectoryVersion?: string } | undefined,
    @Request() req: AuthenticatedRequest
  ) {
    const userId = this.requireProjectActor(req);
    return this.projectsService.renumberChapters(id, userId, data?.expectedDirectoryVersion);
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/import/preview')
  importChapterPreview(
    @Param('id') id: string,
    @Body() data: { content: string },
    @Request() req: AuthenticatedRequest
  ) {
    const userId = this.requireProjectActor(req);
    return this.projectsService.importChapterPreview(id, data.content, userId);
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/knowledge/chapters/import/confirm')
  importChapterConfirm(
    @Param('id') id: string,
    @Body()
    data: {
      content: string;
      chapterNos?: number[];
      autoExtractRelationEvents?: boolean;
      expectedDirectoryVersion?: string;
      expectedChapterVersions?: Array<{ chapterNo: number; chapterId: string; updatedAt: string }>;
    },
    @Request() req: AuthenticatedRequest
  ) {
    const userId = this.requireProjectActor(req);
    return this.projectsService.importChapterConfirm(id, data.content, userId, {
      chapterNos: data.chapterNos,
      autoExtractRelationEvents: data.autoExtractRelationEvents,
      expectedDirectoryVersion: data.expectedDirectoryVersion,
      expectedChapterVersions: data.expectedChapterVersions,
    });
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/write/outline')
  async writeChapterOutline(
    @Param('id') id: string,
    @Body()
    data: {
      chapterNo: number;
      goal: string;
      pov: string;
      mustInclude?: string[];
      avoid?: string[];
      targetWords?: number;
      appearingCharacters?: string[];
      selectedEventIds?: string[];
      selectedEvidenceIds?: string[];
      operationId?: string;
    },
    @Request() req: AuthenticatedRequest,
    @Res() res: ExpressResponse
  ) {
    const userId = req.user?.userId;
    if (!userId) throw new UnauthorizedException();
    this.projectsService.checkAccess(id, userId, ['owner', 'editor']);

    const sse = createSseStreamContext(req, res);
    const writeEvent = (payload: Record<string, unknown>) => {
      if (sse.isAborted()) {
        return false;
      }
      return sse.writeEvent(payload);
    };

    try {
      await this.projectsService.writeChapterOutlineStream(
        id,
        data,
        userId,
        {
          onStart: ({ traceId, chapterNo, outlineId, basis }) => {
            writeEvent({ event: 'start', traceId, chapterNo, outlineId, basis });
          },
          onContent: (text) => {
            writeEvent({ event: 'content', data: text.replace(/\n/g, '\\n') });
          },
          onEnd: ({ traceId, outlineText, outlineId, basis, evidenceSelection }) => {
            writeEvent({ event: 'end', traceId, outlineText, outlineId, basis, evidenceSelection });
          },
          onError: (message) => {
            writeEvent({ event: 'error', data: message });
          },
        },
        sse.abortSignal
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : '生成章节大纲失败';
      writeEvent({ event: 'error', data: message });
    } finally {
      sse.end();
    }
  }

  @UseGuards(JwtAuthGuard)
  @Post()
  async create(
    @Body() data: { name: string; description: string },
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.create(data, this.requireProjectActor(req));
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/members')
  getMembers(@Param('id') id: string, @Request() req: AuthenticatedRequest) {
    return this.projectsService.getMembers(id, this.requireProjectActor(req));
  }

  @UseGuards(JwtAuthGuard)
  @Post(':id/members')
  addMember(
    @Param('id') id: string,
    @Body() data: { userId?: unknown; role?: unknown } | undefined,
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.addMember(
      id,
      this.requireProjectActor(req),
      data?.userId,
      data?.role
    );
  }

  @UseGuards(JwtAuthGuard)
  @Delete(':id/members/:memberId')
  removeMember(
    @Param('id') id: string,
    @Param('memberId') memberId: string,
    @Request() req: AuthenticatedRequest
  ) {
    return this.projectsService.removeMember(id, this.requireProjectActor(req), memberId);
  }

  private requireProjectActor(req: AuthenticatedRequest): string {
    const userId = req.user?.userId;
    if (typeof userId !== 'string' || !userId.trim()) {
      throw new UnauthorizedException();
    }
    return userId;
  }
}
