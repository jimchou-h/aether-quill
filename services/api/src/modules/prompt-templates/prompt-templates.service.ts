import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
  ServiceUnavailableException,
  forwardRef,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ProjectsService } from '../projects/projects.service';
import { PrismaService } from '../../prisma/prisma.service';
import { usePostgresPersistence } from '../../persistence/use-postgres';
import { createAsyncSerialQueue } from '../../persistence/async-serial-queue';
import {
  loadPromptTemplatesFromPostgres,
  PROMPT_TEMPLATES_PG_TX_OPTIONS,
  PromptTemplateWriteConflict,
  promptTemplateKey,
  writePromptTemplateChanges,
  type PersistedPromptTemplatesPayload,
  type PromptTemplateSnapshot,
  type PromptTemplateWrite,
  type RestoredPromptTemplatesState,
} from '../../persistence/prompt-templates-pg-sync';
import {
  TemplateRecord,
  TemplateVersion,
  PublishResult,
  TemplateCategory,
} from './prompt-templates.entity';
import {
  isBlankPromptText,
  pickSystemTemplate,
  promptTemplateUpdateChanged,
  resolveEffectiveSystemPromptContent,
  WAREHOUSE_DEFAULT_SYSTEM_PROMPT,
} from './prompt-template-draft.util';

interface PersistedTemplateState {
  templates: Array<{
    id: string;
    projectId: string;
    name: string;
    category: TemplateCategory;
    content: string;
    version: number;
    isPublished: boolean;
    createdAt: string;
    updatedAt: string;
  }>;
  versions: Record<
    string,
    Array<{
      version: number;
      content: string;
      createdAt: string;
      isPublished: boolean;
    }>
  >;
}

const DEFAULT_TEMPLATES: Array<{ name: string; category: TemplateCategory; content: string }> = [
  {
    name: '系统默认模板',
    category: 'system',
    content: WAREHOUSE_DEFAULT_SYSTEM_PROMPT,
  },
  {
    name: '章节写作模板',
    category: 'chapter',
    content:
      '撰写第{chapterNo}章正文。\n写作目标：{goal}\n叙事视角：{pov}\n说明：RAG Orchestrator 会将项目 systemPrompt、人物、大纲与近期章节摘要注入【参考上下文】，将知识库向量检索结果注入【检索证据】；本模板仅描述章节任务骨架。\n字数期望：{targetWords}',
  },
  {
    name: '人物模板-基础版',
    category: 'persona',
    content: '角色身份：\n角色语气：\n角色禁忌：\n角色关系：',
  },
];

type NewTemplate = { name: string; category: TemplateCategory; content: string };
type TemplateUpdate = { name?: string; content?: string };
type TemplateMutation<T> = { result: T; changes?: PromptTemplateWrite[]; mirror?: TemplateRecord };
const EDITOR_ROLES: ('owner' | 'editor')[] = ['owner', 'editor'];

@Injectable()
export class PromptTemplatesService implements OnModuleInit {
  private readonly storagePath = join(resolve(process.cwd()), 'data', 'prompt-templates.json');

  private snapshots: PromptTemplateSnapshot[] = [];
  private resolveReady!: () => void;
  readonly whenReady: Promise<void>;
  /** hydrate 完成前禁止落盘，避免空内存把 PG 里已发布模板冲掉 */
  private persistAllowed = false;
  private readonly writeQueue = createAsyncSerialQueue();
  private unreadableJson = false;

  constructor(
    @Inject(forwardRef(() => ProjectsService))
    private readonly projectsService: ProjectsService,
    private readonly prisma: PrismaService
  ) {
    this.whenReady = new Promise<void>((resolve) => {
      this.resolveReady = resolve;
    });
    if (usePostgresPersistence()) {
      return;
    }
    const restored = this.restoreStateFromDisk();
    if (restored) {
      this.applyRestored(restored);
    }
    this.persistAllowed = !this.unreadableJson;
    this.resolveReady();
  }

  async onModuleInit() {
    await this.projectsService.persistenceReady;
    if (!usePostgresPersistence()) {
      return;
    }
    let hydrated = false;
    try {
      const fromPg = await loadPromptTemplatesFromPostgres(this.prisma);
      if (fromPg) {
        this.applyRestored(fromPg);
      } else {
        const fromDisk = this.restoreStateFromDisk();
        if (fromDisk && fromDisk.templates.length > 0) {
          const changes = this.restoreSnapshots(fromDisk).map((after) => ({ after }));
          await this.prisma.$transaction(async (tx) => {
            if ((await tx.promptTemplate.count()) === 0)
              await writePromptTemplateChanges(tx, changes);
          }, PROMPT_TEMPLATES_PG_TX_OPTIONS);
          const imported = await loadPromptTemplatesFromPostgres(this.prisma);
          if (imported) this.applyRestored(imported);
        }
      }
      hydrated = true;
    } catch (err) {
      console.error('[persistence] prompt-templates PG 初始化失败', err);
    } finally {
      this.persistAllowed = hydrated;
      this.resolveReady();
    }
  }

  private applyRestored(restored: RestoredPromptTemplatesState) {
    this.snapshots = this.restoreSnapshots(restored);
  }

  private restoreSnapshots(restored: RestoredPromptTemplatesState): PromptTemplateSnapshot[] {
    return restored.templates.map((template) => ({
      template,
      versions:
        restored.versions[promptTemplateKey(template.projectId, template.id)] ??
        restored.versions[template.id] ??
        [],
    }));
  }

  requireProjectAccess(projectId: string, actorId: string, write = false) {
    try {
      return this.projectsService.checkAccess(projectId, actorId, write ? EDITOR_ROLES : undefined);
    } catch (error) {
      if (error instanceof NotFoundException) throw new NotFoundException('未找到项目');
      throw error;
    }
  }

  findByProject(projectId: string): TemplateRecord[] {
    this.projectsService.findOne(projectId);
    return this.snapshots
      .filter(({ template }) => template.projectId === projectId)
      .map(({ template }) => template);
  }

  /** 运行时注入 orchestrator 的项目级 systemPromptText（优先已发布 system 模板，回退 settings） */
  resolveProjectSystemPromptText(projectId: string): string {
    this.projectsService.findOne(projectId);
    const system = this.findSystemTemplate(projectId);
    return resolveEffectiveSystemPromptContent(
      system?.template,
      system?.versions,
      this.projectsService.getSettings(projectId).systemPromptText
    );
  }

  private findSystemTemplate(projectId: string): PromptTemplateSnapshot | undefined {
    const template = pickSystemTemplate(this.findByProject(projectId));
    return this.snapshots.find((row) => row.template === template);
  }

  private findSnapshot(projectId: string, id: string): PromptTemplateSnapshot {
    this.projectsService.findOne(projectId);
    const snapshot = this.snapshots.find(
      ({ template }) => template.projectId === projectId && template.id === id
    );
    if (!snapshot) throw new NotFoundException('未找到模板');
    return snapshot;
  }

  findById(projectId: string, id: string): TemplateRecord {
    return this.findSnapshot(projectId, id).template;
  }

  getVersions(projectId: string, id: string): TemplateVersion[] {
    return this.findSnapshot(projectId, id).versions;
  }

  async getPromptConfig(projectId: string, actorId: string) {
    await this.whenReady;
    const member = this.requireProjectAccess(projectId, actorId);
    if (
      member.role !== 'viewer' &&
      this.persistAllowed &&
      this.findByProject(projectId).length === 0
    ) {
      await this.initDefaults(projectId, actorId, true);
    }
    const templates = this.findByProject(projectId);
    return {
      systemPromptText:
        pickSystemTemplate(templates)?.content?.trim() ||
        this.resolveProjectSystemPromptText(projectId),
      activePersonaId: null,
      templates,
    };
  }

  create(projectId: string, payload: NewTemplate, actorId: string): Promise<TemplateRecord> {
    return this.mutate(projectId, actorId, () =>
      this.saveSnapshot(this.newTemplate(projectId, payload))
    );
  }

  initDefaults(projectId: string, actorId: string, onlyIfEmpty = false): Promise<TemplateRecord[]> {
    return this.mutate(projectId, actorId, () => {
      const current = this.findByProject(projectId);
      if (onlyIfEmpty && current.length > 0) return { result: [] };
      const settingsText = this.projectsService.getSettings(projectId).systemPromptText?.trim();
      const additions = DEFAULT_TEMPLATES.filter(
        (def) =>
          !current.some(
            (row) =>
              row.category === def.category && (def.category === 'system' || row.name === def.name)
          )
      ).map((def) =>
        this.newTemplate(projectId, {
          ...def,
          content: def.category === 'system' && settingsText ? settingsText : def.content,
        })
      );
      return {
        result: additions.map(({ template }) => template),
        changes: additions.map((after) => ({ after })),
        mirror: additions.find(({ template }) => template.category === 'system')?.template,
      };
    });
  }

  update(
    projectId: string,
    id: string,
    payload: TemplateUpdate,
    actorId: string
  ): Promise<TemplateRecord> {
    return this.mutate(projectId, actorId, () => {
      const before = this.findSnapshot(projectId, id);
      return this.saveSnapshot(this.draftSnapshot(before, payload), before);
    });
  }

  savePromptConfig(projectId: string, text: string | undefined, actorId: string) {
    return this.mutate<{
      systemPromptText: string;
      templates?: TemplateRecord[];
      templateId?: string;
      version?: number;
      isPublished?: boolean;
    }>(projectId, actorId, () => {
      if (text === undefined)
        return { result: { systemPromptText: '', templates: this.findByProject(projectId) } };
      if (typeof text !== 'string' || isBlankPromptText(text)) {
        throw new BadRequestException('systemPromptText 不能为空');
      }
      const before = this.findSystemTemplate(projectId);
      const draft = before
        ? this.draftSnapshot(before, { content: text })
        : this.newSystemTemplate(projectId, text);
      const { template } = draft;
      return {
        ...this.saveSnapshot(draft, before),
        result: {
          systemPromptText: template.content,
          templateId: template.id,
          version: template.version,
          isPublished: template.isPublished,
        },
      };
    });
  }

  publish(projectId: string, id: string, actorId: string): Promise<PublishResult> {
    return this.mutate(projectId, actorId, () => {
      const before = this.findSnapshot(projectId, id);
      return this.preparePublish(before, before);
    });
  }

  publishConfig(projectId: string, text: string | undefined, actorId: string) {
    return this.mutate<PublishResult | { message: string; configId: null; version: number }>(
      projectId,
      actorId,
      () => {
        const before = this.findSystemTemplate(projectId);
        if (typeof text === 'string') {
          if (isBlankPromptText(text)) throw new BadRequestException('systemPromptText 不能为空');
          const draft = before
            ? this.draftSnapshot(before, { content: text })
            : this.newSystemTemplate(projectId, text);
          return this.preparePublish(before, draft);
        }
        if (!before)
          return { result: { message: '没有可发布的系统模板', configId: null, version: 0 } };
        return this.preparePublish(before, before);
      }
    );
  }

  rollback(
    projectId: string,
    id: string,
    targetVersion: number | undefined,
    actorId: string
  ): Promise<TemplateRecord> {
    return this.mutate(projectId, actorId, () => {
      const before = this.findSnapshot(projectId, id);
      return this.saveSnapshot(this.rollbackSnapshot(before, targetVersion), before);
    });
  }

  rollbackConfig(projectId: string, targetVersion: number | undefined, actorId: string) {
    return this.mutate<TemplateRecord | { message: string }>(projectId, actorId, () => {
      const before = this.findSystemTemplate(projectId);
      return before
        ? this.saveSnapshot(this.rollbackSnapshot(before, targetVersion), before)
        : { result: { message: '没有可回滚的系统模板' } };
    });
  }

  async remove(projectId: string, id: string, actorId: string): Promise<void> {
    await this.mutate(projectId, actorId, () => ({
      result: undefined,
      changes: [{ before: this.findSnapshot(projectId, id) }],
    }));
  }

  private newSystemTemplate(projectId: string, text: string): PromptTemplateSnapshot {
    return this.newTemplate(projectId, { name: '系统默认模板', category: 'system', content: text });
  }

  private newTemplate(projectId: string, payload: NewTemplate): PromptTemplateSnapshot {
    const name = typeof payload?.name === 'string' ? payload.name.trim() : '';
    const content = typeof payload?.content === 'string' ? payload.content.trim() : '';
    if (!name) throw new BadRequestException('name 不能为空');
    if (!content) throw new BadRequestException('content 不能为空');

    const now = new Date();
    const template: TemplateRecord = {
      id: randomUUID(),
      projectId,
      name,
      category: payload.category || 'custom',
      content,
      version: 1,
      isPublished: false,
      createdAt: now,
      updatedAt: now,
    };
    return { template, versions: [{ version: 1, content, createdAt: now, isPublished: false }] };
  }

  private saveSnapshot(
    after: PromptTemplateSnapshot,
    before?: PromptTemplateSnapshot
  ): TemplateMutation<TemplateRecord> {
    return after === before
      ? { result: after.template }
      : { result: after.template, changes: [{ before, after }], mirror: after.template };
  }

  private draftSnapshot(
    before: PromptTemplateSnapshot,
    payload: TemplateUpdate
  ): PromptTemplateSnapshot {
    const { template } = before;
    if (
      payload.content !== undefined &&
      (typeof payload.content !== 'string' || isBlankPromptText(payload.content))
    ) {
      throw new BadRequestException('content 不能为空');
    }
    if (payload.name !== undefined && typeof payload.name !== 'string') {
      throw new BadRequestException('name 必须是文本');
    }
    if (
      !promptTemplateUpdateChanged({
        currentContent: template.content,
        currentName: template.name,
        nextContent: payload.content,
        nextName: payload.name,
      })
    )
      return before;

    return this.appendDraft(
      before,
      payload.content ?? template.content,
      payload.name?.trim() || template.name
    );
  }

  private rollbackSnapshot(
    before: PromptTemplateSnapshot,
    targetVersion?: number
  ): PromptTemplateSnapshot {
    if (before.versions.length < 2) throw new BadRequestException('没有可供回滚的上一版本');
    const target = targetVersion
      ? before.versions.find((row) => row.version === targetVersion)
      : [...before.versions].reverse().find((row) => row.version < before.template.version);
    if (!target) throw new BadRequestException('未找到目标回滚版本');
    return this.appendDraft(before, target.content, before.template.name);
  }

  private versionHistory(snapshot: PromptTemplateSnapshot): TemplateVersion[] {
    const { template, versions } = snapshot;
    const current = versions.find((row) => row.version === template.version);
    if (current) {
      return template.isPublished && !current.isPublished
        ? versions.map((row) => (row === current ? { ...row, isPublished: true } : row))
        : versions;
    }
    return [
      ...versions,
      {
        version: template.version,
        content: template.content,
        createdAt: template.updatedAt,
        isPublished: template.isPublished,
      },
    ];
  }

  private appendDraft(
    before: PromptTemplateSnapshot,
    content: string,
    name: string
  ): PromptTemplateSnapshot {
    const now = this.nextUpdatedAt(before.template);
    const version = before.template.version + 1;
    const template = {
      ...before.template,
      name,
      content,
      version,
      isPublished: false,
      updatedAt: now,
    };
    const versions = [
      ...this.versionHistory(before),
      { version, content, createdAt: now, isPublished: false },
    ];
    return { template, versions };
  }

  private preparePublish(
    before: PromptTemplateSnapshot | undefined,
    draft: PromptTemplateSnapshot
  ): TemplateMutation<PublishResult> {
    const template = {
      ...draft.template,
      isPublished: true,
      updatedAt: this.nextUpdatedAt(draft.template),
    };
    const versions = this.versionHistory(draft).map((row) => ({
      ...row,
      isPublished: row.version === template.version,
    }));
    return {
      result: {
        configId: template.id,
        version: template.version,
        publishedAt: template.updatedAt.toISOString(),
      },
      changes: [{ before, after: { template, versions } }],
      mirror: template,
    };
  }

  private nextUpdatedAt(template: TemplateRecord) {
    return new Date(Math.max(Date.now(), template.updatedAt.getTime() + 1));
  }

  private async mutate<T>(
    projectId: string,
    actorId: string,
    prepare: () => TemplateMutation<T>
  ): Promise<T> {
    this.requireProjectAccess(projectId, actorId, true);
    await this.whenReady;
    let result!: T;
    await this.writeQueue.enqueue(async () => {
      this.requireProjectAccess(projectId, actorId, true);
      const plan = prepare();
      if (plan.changes?.length) await this.commit(projectId, plan.changes, plan.mirror);
      result = plan.result;
    });
    return result;
  }

  private async commit(projectId: string, changes: PromptTemplateWrite[], mirror?: TemplateRecord) {
    if (!this.persistAllowed) throw new ServiceUnavailableException('模板存储暂时不可写');
    const replacements = new Map(changes.map(({ before, after }) => [before, after]));
    const next: PromptTemplateSnapshot[] = [];
    for (const current of this.snapshots) {
      if (!replacements.has(current)) next.push(current);
      else {
        const replacement = replacements.get(current);
        if (replacement) next.push(replacement);
      }
    }
    for (const { before, after } of changes) {
      if (!before && after) next.push(after);
    }

    let previousJson: Buffer | null | undefined;
    const postgres = usePostgresPersistence();
    const persist = async (tx?: Prisma.TransactionClient) => {
      if (tx) {
        try {
          await writePromptTemplateChanges(tx, changes);
        } catch (error) {
          if (error instanceof PromptTemplateWriteConflict) {
            throw new ConflictException('模板已在其他请求中修改，请刷新后重试');
          }
          throw error;
        }
        return;
      }
      if (postgres) throw new Error('缺少模板持久化事务');
      const previous = existsSync(this.storagePath) ? readFileSync(this.storagePath) : null;
      this.writeJsonSnapshot(JSON.stringify(this.buildPersistedPayload(next), null, 2));
      previousJson = previous;
    };

    try {
      const mirrorText = this.settingsMirrorText(projectId, mirror);
      if (mirrorText !== undefined) {
        await this.projectsService.commitPromptSystemSetting(projectId, mirrorText, persist);
      } else if (postgres) {
        await this.prisma.$transaction(persist, PROMPT_TEMPLATES_PG_TX_OPTIONS);
      } else {
        await persist();
      }
    } catch (error) {
      if (previousJson !== undefined) {
        try {
          if (previousJson === null) unlinkSync(this.storagePath);
          else this.writeJsonSnapshot(previousJson);
        } catch {
          this.persistAllowed = false;
          console.error('[persistence] 模板设置提交失败后的 JSON 恢复失败');
        }
      }
      throw error;
    }
    this.snapshots = next;
  }

  private settingsMirrorText(projectId: string, template?: TemplateRecord): string | undefined {
    if (template?.category !== 'system') return;
    const content = template.content.trim();
    const current = this.projectsService.getSettings(projectId).systemPromptText?.trim() ?? '';
    if (!content || content === current) return;
    if (content === WAREHOUSE_DEFAULT_SYSTEM_PROMPT && current.length > content.length) return;
    return content;
  }

  private writeJsonSnapshot(content: string | Buffer) {
    mkdirSync(dirname(this.storagePath), { recursive: true });
    const temporary = this.storagePath + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temporary, content, { encoding: 'utf8', flag: 'wx' });
      renameSync(temporary, this.storagePath);
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary);
    }
  }

  private buildPersistedPayload(
    snapshots: PromptTemplateSnapshot[]
  ): PersistedPromptTemplatesPayload {
    const payload: PersistedPromptTemplatesPayload = { templates: [], versions: {} };
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const { template } of snapshots) {
      if (seen.has(template.id)) duplicates.add(template.id);
      seen.add(template.id);
    }
    for (const { template, versions } of snapshots) {
      payload.templates.push({
        ...template,
        createdAt: template.createdAt.toISOString(),
        updatedAt: template.updatedAt.toISOString(),
      });
      const key = duplicates.has(template.id)
        ? promptTemplateKey(template.projectId, template.id)
        : template.id;
      payload.versions[key] = versions.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
      }));
    }
    return payload;
  }

  private restoreStateFromDisk(): RestoredPromptTemplatesState | null {
    if (!existsSync(this.storagePath)) return null;
    try {
      const raw = readFileSync(this.storagePath, 'utf8');
      const parsed = JSON.parse(raw) as PersistedTemplateState;
      return {
        templates: (parsed.templates || []).map((t) => ({
          ...t,
          category: t.category as TemplateCategory,
          createdAt: new Date(t.createdAt),
          updatedAt: new Date(t.updatedAt),
        })),
        versions: Object.fromEntries(
          Object.entries(parsed.versions || {}).map(([id, versions]) => [
            id,
            (versions || []).map((v) => ({
              ...v,
              createdAt: new Date(v.createdAt),
            })),
          ])
        ),
      };
    } catch {
      this.unreadableJson = true;
      console.error('[persistence] 无法读取现有模板 JSON');
      return null;
    }
  }
}
