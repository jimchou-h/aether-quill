import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Post,
  Put,
  Req,
  UnauthorizedException,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ProjectAccessInterceptor } from '../projects/project-access.interceptor';
import { PromptTemplatesService } from './prompt-templates.service';
import { TemplateCategory } from './prompt-templates.entity';

interface PromptTemplateRequest {
  user?: { userId?: string };
}

function actorId(request: PromptTemplateRequest): string {
  if (!request.user?.userId) throw new UnauthorizedException();
  return request.user.userId;
}

@Controller('api/projects/:projectId')
@UseGuards(JwtAuthGuard)
@UseInterceptors(ProjectAccessInterceptor)
export class PromptTemplatesController {
  constructor(@Inject(PromptTemplatesService) private readonly service: PromptTemplatesService) {}

  @Get('prompt-templates')
  async findAll(@Param('projectId') projectId: string, @Req() request: PromptTemplateRequest) {
    await this.authorizeRead(projectId, request);
    return this.service.findByProject(projectId);
  }

  @Post('prompt-templates')
  create(
    @Param('projectId') projectId: string,
    @Body() data: { name: string; category: TemplateCategory; content: string },
    @Req() request: PromptTemplateRequest
  ) {
    return this.service.create(projectId, data, actorId(request));
  }

  @Post('prompt-templates/init')
  initDefaults(@Param('projectId') projectId: string, @Req() request: PromptTemplateRequest) {
    return this.service.initDefaults(projectId, actorId(request));
  }

  @Get('prompt-templates/:templateId')
  async findOne(
    @Param('projectId') projectId: string,
    @Param('templateId') templateId: string,
    @Req() request: PromptTemplateRequest
  ) {
    await this.authorizeRead(projectId, request);
    return this.service.findById(projectId, templateId);
  }

  @Put('prompt-templates/:templateId')
  update(
    @Param('projectId') projectId: string,
    @Param('templateId') templateId: string,
    @Body() data: { name?: string; content?: string },
    @Req() request: PromptTemplateRequest
  ) {
    return this.service.update(projectId, templateId, data, actorId(request));
  }

  @Delete('prompt-templates/:templateId')
  async remove(
    @Param('projectId') projectId: string,
    @Param('templateId') templateId: string,
    @Req() request: PromptTemplateRequest
  ) {
    await this.service.remove(projectId, templateId, actorId(request));
    return { message: '模板已删除' };
  }

  @Post('prompt-templates/:templateId/publish')
  publish(
    @Param('projectId') projectId: string,
    @Param('templateId') templateId: string,
    @Req() request: PromptTemplateRequest
  ) {
    return this.service.publish(projectId, templateId, actorId(request));
  }

  @Post('prompt-templates/:templateId/rollback')
  rollback(
    @Param('projectId') projectId: string,
    @Param('templateId') templateId: string,
    @Body() data: { targetVersion?: number },
    @Req() request: PromptTemplateRequest
  ) {
    return this.service.rollback(projectId, templateId, data?.targetVersion, actorId(request));
  }

  @Get('prompt-templates/:templateId/versions')
  async getVersions(
    @Param('projectId') projectId: string,
    @Param('templateId') templateId: string,
    @Req() request: PromptTemplateRequest
  ) {
    await this.authorizeRead(projectId, request);
    return this.service.getVersions(projectId, templateId);
  }

  @Get('prompt-config')
  getPromptConfig(@Param('projectId') projectId: string, @Req() request: PromptTemplateRequest) {
    return this.service.getPromptConfig(projectId, actorId(request));
  }

  @Put('prompt-config')
  updatePromptConfig(
    @Param('projectId') projectId: string,
    @Body() data: { systemPromptText?: string },
    @Req() request: PromptTemplateRequest
  ) {
    return this.service.savePromptConfig(projectId, data?.systemPromptText, actorId(request));
  }

  @Post('prompt-config/publish')
  publishConfig(
    @Param('projectId') projectId: string,
    @Body() data: { systemPromptText?: string },
    @Req() request: PromptTemplateRequest
  ) {
    return this.service.publishConfig(projectId, data?.systemPromptText, actorId(request));
  }

  @Post('prompt-config/rollback')
  rollbackConfig(
    @Param('projectId') projectId: string,
    @Body() data: { version?: number; targetVersion?: number },
    @Req() request: PromptTemplateRequest
  ) {
    return this.service.rollbackConfig(
      projectId,
      data?.version ?? data?.targetVersion,
      actorId(request)
    );
  }

  private async authorizeRead(projectId: string, request: PromptTemplateRequest): Promise<void> {
    const userId = actorId(request);
    await this.service.whenReady;
    this.service.requireProjectAccess(projectId, userId);
  }
}
