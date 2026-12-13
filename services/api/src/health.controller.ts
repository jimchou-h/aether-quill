import { Controller, Get } from '@nestjs/common';
import { ApiReadinessService } from './api-readiness.service';

@Controller()
export class HealthController {
  constructor(private readonly readiness: ApiReadinessService) {}

  @Get('health')
  health() {
    return { status: 'ok', timestamp: new Date().toISOString() };
  }

  @Get('ready')
  async ready() {
    const checks = await this.readiness.requireReady();
    return { status: 'ready', service: 'api', checks };
  }

  @Get()
  root() {
    return { message: 'Aether Quill API Service', version: '1.0.0' };
  }
}
