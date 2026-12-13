import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { join, resolve } from 'node:path';
import { usePostgresPersistence } from '../../persistence/use-postgres';
import { PrismaService } from '../../prisma/prisma.service';
import type { ProjectMember, ProjectRecord, ProjectRole } from './project-core.types';

interface LegacyProjectCore {
  projects?: Array<
    Omit<ProjectRecord, 'createdAt' | 'updatedAt'> & { createdAt: string; updatedAt: string }
  >;
  members?: Array<Omit<ProjectMember, 'createdAt'> & { createdAt: string }>;
}

export interface CommittedProjectAccess {
  project: ProjectRecord;
  member: ProjectMember;
}

const projectMetadata = {
  id: true,
  name: true,
  description: true,
  createdAt: true,
  updatedAt: true,
} as const;

const reservedProjectRouteNames = new Set([
  'workbench',
  'knowledge',
  'settings',
  'documents',
  'chapters',
  'members',
  'workspace',
  'export',
  'write',
]);

@Injectable()
export class ProjectCoreService implements OnModuleInit {
  readonly projects: ProjectRecord[] = [];
  readonly members: ProjectMember[] = [];
  private committedSnapshotLoaded = false;
  private readonly requestAccess = new AsyncLocalStorage<CommittedProjectAccess>();

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async onModuleInit(): Promise<void> {
    if (this.committedSnapshotLoaded) return;
    if (!usePostgresPersistence()) {
      this.restoreLegacyCore();
      return;
    }

    const rows = await this.prisma.project.findMany({
      select: {
        id: true,
        name: true,
        description: true,
        createdAt: true,
        updatedAt: true,
        members: {
          select: { userId: true, projectId: true, role: true, createdAt: true },
          orderBy: { createdAt: 'asc' },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    if (this.committedSnapshotLoaded) return;

    const projects = rows.map(({ id, name, description, createdAt, updatedAt }) => ({
      id,
      name,
      description,
      createdAt,
      updatedAt,
    }));
    const members = rows.flatMap(({ members: projectMembers }) =>
      projectMembers.map((member) => ({ ...member, role: member.role as ProjectRole }))
    );
    this.replaceCommitted(projects, members);
  }

  private restoreLegacyCore() {
    const storagePath = join(resolve(process.cwd()), 'data', 'project-workspaces.json');
    let raw: string;
    try {
      raw = readFileSync(storagePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.replaceCommitted([], []);
      return;
    }
    const snapshot = JSON.parse(raw) as LegacyProjectCore | null;
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      throw new Error('项目工作区档案格式无效');
    }
    const projects = (snapshot.projects ?? []).map((project) => ({
      ...project,
      createdAt: new Date(project.createdAt),
      updatedAt: new Date(project.updatedAt),
    }));
    const members = (snapshot.members ?? []).map((member) => ({
      ...member,
      createdAt: new Date(member.createdAt),
    }));
    this.replaceCommitted(projects, members);
  }

  replaceCommitted(projects: readonly ProjectRecord[], members: readonly ProjectMember[]): void {
    this.projects.splice(0, this.projects.length, ...projects);
    this.members.splice(0, this.members.length, ...members);
    this.committedSnapshotLoaded = true;
  }

  async readCommittedAccess(projectId: string, userId: string): Promise<CommittedProjectAccess> {
    this.assertProjectId(projectId);
    const access = await this.prisma.projectMember.findUnique({
      where: { userId_projectId: { userId, projectId } },
      select: {
        projectId: true,
        userId: true,
        role: true,
        createdAt: true,
        project: { select: projectMetadata },
      },
    });
    if (!access) throw new NotFoundException(`用户无权访问项目: ${projectId}`);
    const { project, role, ...member } = access;
    return { project, member: { ...member, role: role as ProjectRole } };
  }

  listCommittedProjects(userId: string): Promise<ProjectRecord[]> {
    return this.prisma.project.findMany({
      where: { members: { some: { userId } } },
      select: projectMetadata,
      orderBy: { createdAt: 'asc' },
    });
  }

  withCommittedAccess<T>(access: CommittedProjectAccess, action: () => T): T {
    return this.requestAccess.run(access, action);
  }

  async runWithProjectAccess<T>(projectId: string, userId: string, action: () => T): Promise<T> {
    if (!usePostgresPersistence()) return action();
    const access = await this.readCommittedAccess(projectId, userId);
    return this.withCommittedAccess(access, action);
  }

  scopedProject(projectId: string): ProjectRecord | undefined {
    const access = this.requestAccess.getStore();
    return access?.project.id === projectId ? access.project : undefined;
  }

  scopedMember(projectId: string, userId: string): ProjectMember | undefined {
    const member = this.requestAccess.getStore()?.member;
    return member?.projectId === projectId && member.userId === userId ? member : undefined;
  }

  assertProjectId(id: string): void {
    const normalizedId = id.trim().toLowerCase();
    if (!normalizedId) {
      throw new BadRequestException('projectId 不能为空');
    }
    if (reservedProjectRouteNames.has(normalizedId)) {
      throw new BadRequestException(
        `projectId 无效: ${id}。该值是前端页面路由名，不是项目 ID。请先调用 GET /api/projects 获取真实项目 ID。`
      );
    }
  }

  findOne(
    projectId: string,
    userId?: string,
    allowedRoles?: readonly ProjectRole[]
  ): ProjectRecord {
    if (userId) this.checkAccess(projectId, userId, allowedRoles);
    else this.assertProjectId(projectId);
    const project =
      this.scopedProject(projectId) ?? this.projects.find(({ id }) => id === projectId);
    if (!project) throw new NotFoundException(`未找到项目: ${projectId}`);
    return project;
  }

  checkAccess(
    projectId: string,
    userId: string,
    allowedRoles?: readonly ProjectRole[]
  ): ProjectMember {
    this.assertProjectId(projectId);
    const member =
      this.scopedMember(projectId, userId) ??
      this.members.find((entry) => entry.projectId === projectId && entry.userId === userId);
    if (!member) throw new NotFoundException(`用户无权访问项目: ${projectId}`);
    if (allowedRoles && !allowedRoles.includes(member.role)) {
      throw new NotFoundException(`用户权限不足，需要: ${allowedRoles.join('或')}`);
    }
    return member;
  }
}
