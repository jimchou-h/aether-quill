import assert from 'node:assert/strict';
import { test } from 'node:test';
import axios from 'axios';
import { ProjectsService } from './projects.service';

test('usage lookup enforces project access and uses a private token', async () => {
  const service = Object.create(ProjectsService.prototype) as ProjectsService;
  const internal = service as unknown as {
    authorOperations: Map<string, string>;
    registerAuthorOperation: (project: string, operation: string) => string;
    findOne: (project: string, user: string) => unknown;
    getRagOrchestratorUrl: () => string;
  };
  internal.authorOperations = new Map();
  const token = internal.registerAuthorOperation('p1', 'public-trace');
  assert.match(token, /^[0-9a-f-]{36}$/);
  internal.findOne = (project, user) => {
    assert.equal(user, 'user');
    if (project === 'forbidden') throw new Error('denied');
  };
  internal.getRagOrchestratorUrl = () => 'http://localhost';
  const original = axios.get;
  let called = false;
  axios.get = (async (url: string, config: { headers: { Authorization: string } }) => {
    called = true;
    assert.equal(url, 'http://localhost/api/projects/p1/author-operation-usage');
    assert.equal(config.headers.Authorization, `Bearer ${token}`);
    return { data: null };
  }) as typeof axios.get;
  try {
    assert.equal(await service.getAuthorOperationUsage('p1', 'public-trace', 'user'), null);
    assert.equal(called, true);
    called = false;
    await assert.rejects(service.getAuthorOperationUsage('p2', 'public-trace', 'user'));
    await assert.rejects(
      service.getAuthorOperationUsage('forbidden', 'public-trace', 'user'),
      /denied/
    );
    assert.equal(called, false);
  } finally {
    axios.get = original;
  }
});

test('project usage checks access before contacting the orchestrator', async () => {
  const service = Object.create(ProjectsService.prototype) as ProjectsService;
  const internal = service as unknown as {
    findOne: (project: string, user: string) => unknown;
    getRagOrchestratorUrl: () => string;
  };
  internal.findOne = (project) => {
    if (project !== 'allowed') throw new Error('denied');
  };
  internal.getRagOrchestratorUrl = () => 'http://localhost';
  const original = axios.get;
  let calls = 0;
  axios.get = (async (_url: string, config: { headers: Record<string, string> }) => {
    calls++;
    assert.match(config.headers['x-aq-usage-signature'], /^[a-f0-9]{64}$/);
    return { data: { page: 1 } };
  }) as typeof axios.get;
  try {
    await assert.rejects(service.getProjectTokenUsage('other', 'user'), /denied/);
    assert.equal(calls, 0);
    assert.deepEqual(await service.getProjectTokenUsage('allowed', 'user'), { page: 1 });
    assert.equal(calls, 1);
  } finally {
    axios.get = original;
  }
});
