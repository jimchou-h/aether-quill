import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ProjectsService } from './modules/projects/projects.service';
import { usePostgresPersistence } from './persistence/use-postgres';
import { PrismaService } from './prisma/prisma.service';

const POSTGRES_PROBE_TIMEOUT_MS = 1_500;

@Injectable()
export class ApiReadinessService {
  private pendingProbe?: Promise<boolean>;

  constructor(
    private readonly projects: ProjectsService,
    private readonly prisma: PrismaService
  ) {}

  async requireReady() {
    const workspace = this.projects.isWorkspaceInitialized ? 'ok' : 'unavailable';
    const postgresql = usePostgresPersistence()
      ? (await this.checkPostgres())
        ? 'ok'
        : 'unavailable'
      : 'disabled';
    const checks = { workspace, postgresql } as const;
    const unavailable = Object.entries(checks)
      .filter(([, state]) => state === 'unavailable')
      .map(([dependency]) => dependency);
    if (unavailable.length) {
      throw new ServiceUnavailableException({
        error: 'API_NOT_READY',
        message: `API not ready: ${unavailable.join(', ')}`,
      });
    }
    return checks;
  }

  private checkPostgres(): Promise<boolean> {
    this.pendingProbe ??= this.probePostgres().finally(() => {
      this.pendingProbe = undefined;
    });
    return this.pendingProbe;
  }

  private async probePostgres(): Promise<boolean> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.prisma.$queryRaw`SELECT 1`.then(
          () => true,
          () => false
        ),
        new Promise<boolean>((resolve) => {
          timeout = setTimeout(() => resolve(false), POSTGRES_PROBE_TIMEOUT_MS);
        }),
      ]);
    } catch {
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }
}
