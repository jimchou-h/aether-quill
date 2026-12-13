import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Put,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { TaskPromptsService } from './task-prompts.service';

interface TaskPromptRequest {
  user?: { userId?: string };
}

function userId(request: TaskPromptRequest): string {
  if (!request.user?.userId) throw new UnauthorizedException();
  return request.user.userId;
}

@Controller()
@UseGuards(JwtAuthGuard)
export class TaskPromptsController {
  constructor(@Inject(TaskPromptsService) private readonly service: TaskPromptsService) {}

  @Get('api/projects/:projectId/task-prompts')
  list(@Param('projectId') projectId: string, @Req() request: TaskPromptRequest) {
    const actor = userId(request);
    return this.service.runForProjectActor(projectId, actor, () =>
      this.service.listByProject(projectId, actor)
    );
  }

  @Get('api/projects/:projectId/task-prompts/:templateKey')
  getOne(
    @Param('projectId') projectId: string,
    @Param('templateKey') templateKey: string,
    @Req() request: TaskPromptRequest
  ) {
    const actor = userId(request);
    return this.service.runForProjectActor(projectId, actor, () =>
      this.service.getDetail(projectId, decodeURIComponent(templateKey), actor)
    );
  }

  @Put('api/projects/:projectId/task-prompts/:templateKey')
  saveDraft(
    @Param('projectId') projectId: string,
    @Param('templateKey') templateKey: string,
    @Body() body: { draftText?: string },
    @Req() request: TaskPromptRequest
  ) {
    const actor = userId(request);
    return this.service.runForProjectActor(projectId, actor, () =>
      this.service.saveDraft(
        projectId,
        decodeURIComponent(templateKey),
        body?.draftText ?? '',
        actor
      )
    );
  }

  @Post('api/projects/:projectId/task-prompts/:templateKey/publish')
  publish(
    @Param('projectId') projectId: string,
    @Param('templateKey') templateKey: string,
    @Req() request: TaskPromptRequest
  ) {
    const actor = userId(request);
    return this.service.runForProjectActor(projectId, actor, () =>
      this.service.publish(projectId, decodeURIComponent(templateKey), actor)
    );
  }

  @Post('api/projects/:projectId/task-prompts/:templateKey/rollback')
  rollback(
    @Param('projectId') projectId: string,
    @Param('templateKey') templateKey: string,
    @Body() body: { targetVersion?: number },
    @Req() request: TaskPromptRequest
  ) {
    const actor = userId(request);
    return this.service.runForProjectActor(projectId, actor, () =>
      this.service.rollback(projectId, decodeURIComponent(templateKey), body?.targetVersion, actor)
    );
  }
}
