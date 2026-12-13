/** 下一章讨论与手工摘要 HTTP 入口；契约见 openapi/paths/projects/next-chapter-discussion*.yaml。 */

import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Request,
  Res,
  UnauthorizedException,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ragGatewayHeaders } from '../auth/rag-gateway-auth';
import { createSseStreamContext } from '../../common/sse-stream.util';
import type { DiscussionEvidenceRef } from '@aether-quill/config';
import { NextChapterDiscussionService } from './next-chapter-discussion.service';
import type { DiscussionHistoryMessage } from './next-chapter-discussion.prompt.util';
import { ProjectsService } from './projects.service';
import { ProjectAccessInterceptor } from './project-access.interceptor';

interface AuthenticatedRequest extends ExpressRequest {
  user?: { userId: string; email: string; name: string };
}

export interface NextChapterDiscussionSummaryPort {
  updateManualSummary(
    projectId: string,
    chapterNo: number,
    payload: {
      summary?: string;
      plot?: string;
      characters?: string;
      openThreads?: string;
      expectedVersion?: string;
      expectedChapterUpdatedAt?: string;
    },
    userId: string
  ): Promise<{
    chapterNo: number;
    summary: string;
    summarySource: 'manual';
    summaryVersion: string;
    reindexStarted: boolean;
  }>;
}

interface DiscussionBody {
  question: string;
  targetChapterNo: number;
  history?: DiscussionHistoryMessage[];
  selectedDirection?: string;
  personaCardIds?: string[];
  referenceChapterNos?: number[];
}

interface DiscussionDraftBody {
  task?: {
    chapterNo?: number;
    goal?: string;
    pov?: string;
    mustInclude?: string[];
    avoid?: string[];
    targetWords?: number;
    appearingCharacters?: string[];
    selectedEventIds?: string[];
  };
  citations?: unknown[];
  confirmedOutlineText?: string;
  outlineId?: string;
  outlineTraceId?: string;
  operationId?: string;
  discussionSources?: DiscussionEvidenceRef[];
  selectedEventIds?: string[];
}

@Controller('api/projects')
@UseInterceptors(ProjectAccessInterceptor)
export class NextChapterDiscussionController {
  constructor(
    private readonly discussion: NextChapterDiscussionService,
    private readonly projects: ProjectsService,
    @Inject('NEXT_CHAPTER_DISCUSSION_SUMMARY_PORT')
    private readonly summaries: NextChapterDiscussionSummaryPort
  ) {}

  @UseGuards(JwtAuthGuard)
  @Get(':id/next-chapter-discussion/target')
  getTarget(@Param('id') id: string, @Request() req: AuthenticatedRequest) {
    return this.discussion.getDiscussionTarget(id, req.user?.userId ?? '');
  }

  /** 角色卡选择器数据源：经项目鉴权后只返回标识与名称。 */
  @UseGuards(JwtAuthGuard)
  @Get(':id/next-chapter-discussion/persona-cards')
  listPersonaCards(@Param('id') id: string, @Request() req: AuthenticatedRequest) {
    return { cards: this.discussion.listPersonaCardOptions(id, req.user?.userId ?? '') };
  }

  @UseGuards(JwtAuthGuard)
  @HttpCode(200)
  @Post(':id/next-chapter-discussion/stream')
  async stream(
    @Param('id') id: string,
    @Body() body: DiscussionBody,
    @Request() req: AuthenticatedRequest,
    @Res() res: ExpressResponse
  ): Promise<void> {
    const userId = req.user?.userId ?? '';
    const input = {
      projectId: id,
      userId,
      question: body?.question ?? '',
      targetChapterNo: body?.targetChapterNo,
      history: Array.isArray(body?.history) ? body.history : undefined,
      selectedDirection: body?.selectedDirection,
      personaCardIds: Array.isArray(body?.personaCardIds) ? body.personaCardIds : [],
      referenceChapterNos: Array.isArray(body?.referenceChapterNos)
        ? body.referenceChapterNos
        : undefined,
    };
    this.discussion.validate(input);
    const sse = createSseStreamContext(req, res);
    try {
      await this.discussion.streamDiscussion({ ...input, sse });
    } finally {
      sse.end();
    }
  }

  @UseGuards(JwtAuthGuard)
  @HttpCode(200)
  @Post(':id/next-chapter-discussion/outline')
  organizeOutline(
    @Param('id') id: string,
    @Body() body: DiscussionBody,
    @Request() req: AuthenticatedRequest
  ) {
    return this.discussion.organizeOutline({
      projectId: id,
      userId: req.user?.userId ?? '',
      question: body?.question ?? '',
      targetChapterNo: body?.targetChapterNo,
      history: Array.isArray(body?.history) ? body.history : undefined,
      selectedDirection: body?.selectedDirection,
      personaCardIds: Array.isArray(body?.personaCardIds) ? body.personaCardIds : [],
      referenceChapterNos: Array.isArray(body?.referenceChapterNos)
        ? body.referenceChapterNos
        : undefined,
    });
  }

  @UseGuards(JwtAuthGuard)
  @HttpCode(200)
  @Post(':id/next-chapter-discussion/adopt')
  adopt(
    @Param('id') id: string,
    @Body()
    body: {
      targetChapterNo: number;
      outlineText: string;
      goal?: string;
      evidenceRefs?: DiscussionEvidenceRef[];
      overwrite?: boolean;
    },
    @Request() req: AuthenticatedRequest
  ) {
    const userId = req.user?.userId;
    if (typeof userId !== 'string' || !userId.trim()) throw new UnauthorizedException();
    return this.discussion.adoptOutline({
      projectId: id,
      userId,
      targetChapterNo: body?.targetChapterNo,
      outlineText: body?.outlineText ?? '',
      goal: body?.goal ?? '',
      evidenceRefs: Array.isArray(body?.evidenceRefs) ? body.evidenceRefs : [],
      overwrite: body?.overwrite === true,
    });
  }

  /**
   * 讨论来源的正文生成统一入口：先由项目 API 复核目标章、大纲和前文依据，
   * 再用项目权威上下文调用编排器，并把 SSE 原样转发给工作台。
   */
  @UseGuards(JwtAuthGuard)
  @HttpCode(200)
  @Post(':id/discussion/generate-draft/stream')
  async generateDraftFromDiscussion(
    @Param('id') id: string,
    @Body() body: DiscussionDraftBody,
    @Request() req: AuthenticatedRequest,
    @Res() res: ExpressResponse
  ): Promise<void> {
    const userId = req.user?.userId;
    if (!userId) throw new UnauthorizedException();
    this.projects.checkAccess(id, userId, ['owner', 'editor']);
    if (req.aborted || res.destroyed) return;
    const task = body?.task ?? {};
    const chapterNo = Math.trunc(Number(task.chapterNo));
    const confirmedOutlineText = String(body?.confirmedOutlineText ?? '').trim();

    // SSE 头写出后无法再改状态码：校验与复核必须在建流前完成。
    const reconciled = await this.discussion.reconcileDraftSources({
      projectId: id,
      userId,
      chapterNo,
      confirmedOutlineText,
      evidenceRefs: Array.isArray(body?.discussionSources) ? body.discussionSources : [],
    });
    await this.projects.syncDiscussionDraftContext(
      id,
      userId,
      Array.isArray(body?.selectedEventIds) ? body.selectedEventIds : task.selectedEventIds
    );

    if (req.aborted || res.destroyed) return;
    const sse = createSseStreamContext(req, res);
    if (reconciled.reselected) {
      // 复核改变了依据集合时，提示必须活到生成结束：编排器错误替代不了这条业务信号。
      sse.writeEvent({
        event: 'sources_changed',
        data: '最终大纲或来源已变化，本次按当前可核实材料生成',
        targetChapterNo: reconciled.chapterNo,
      });
    }
    try {
      const upstream = await fetch(
        `${this.discussion.getRagOrchestratorUrl()}/api/generate/draft`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...ragGatewayHeaders(id) },
          redirect: 'error',
          signal: sse.abortSignal,
          body: JSON.stringify({
            projectId: id,
            task: { ...task, chapterNo: reconciled.chapterNo },
            citations: Array.isArray(body?.citations) ? body.citations : [],
            confirmedOutlineText,
            outlineId: body?.outlineId,
            outlineTraceId: body?.outlineTraceId,
            operationId: body?.operationId,
            operationType: 'new-chapter',
            phase: 'draft',
            discussionSources: reconciled.discussionSources,
            discussionStaleChapterNos: reconciled.staleChapterNos,
          }),
        }
      );
      if (!upstream.ok || !upstream.body) {
        const detail = await upstream.text().catch(() => '');
        sse.writeEvent({
          event: 'error',
          data: `正文生成上游返回 ${upstream.status}：${detail.slice(0, 300)}`,
        });
        return;
      }
      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let upstreamDone = false;
      while (!upstreamDone) {
        const { done, value } = await reader.read();
        if (done || sse.isAborted()) {
          upstreamDone = true;
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data:')) {
              continue;
            }
            const raw = line.slice(5).trim();
            if (!raw) {
              continue;
            }
            try {
              sse.writeEvent(JSON.parse(raw) as Record<string, unknown>);
            } catch {
              sse.writeEvent({ event: 'error', data: raw });
            }
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
      if (buffer.trim()) {
        const line = buffer.split('\n').find((item) => item.startsWith('data:'));
        if (line) {
          try {
            sse.writeEvent(JSON.parse(line.slice(5).trim()) as Record<string, unknown>);
          } catch {
            // 忽略上游不完整尾帧
          }
        }
      }
    } catch (error) {
      sse.writeEvent({
        event: 'error',
        data: error instanceof Error ? error.message : '正文生成失败',
      });
    } finally {
      sse.end();
    }
  }

  @UseGuards(JwtAuthGuard)
  @HttpCode(200)
  @Put(':id/knowledge/chapters/:chapterNo/summary')
  updateSummary(
    @Param('id') id: string,
    @Param('chapterNo') chapterNo: string,
    @Body()
    body: {
      summary?: string;
      plot?: string;
      characters?: string;
      openThreads?: string;
      expectedVersion?: string;
      expectedChapterUpdatedAt?: string;
    },
    @Request() req: AuthenticatedRequest
  ) {
    const userId = req.user?.userId;
    if (typeof userId !== 'string' || !userId.trim()) throw new UnauthorizedException();
    return this.summaries.updateManualSummary(
      id,
      Number(chapterNo),
      {
        ...(typeof body?.summary === 'string' ? { summary: body.summary } : {}),
        ...(typeof body?.plot === 'string' ? { plot: body.plot } : {}),
        ...(typeof body?.characters === 'string' ? { characters: body.characters } : {}),
        ...(typeof body?.openThreads === 'string' ? { openThreads: body.openThreads } : {}),
        expectedVersion: body?.expectedVersion,
        expectedChapterUpdatedAt: body?.expectedChapterUpdatedAt,
      },
      userId
    );
  }
}
