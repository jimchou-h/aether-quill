import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const chapter = {
  chapterNo: 1,
  title: '部署验收合成样章',
  content: Array.from(
    { length: 4 },
    (_, index) => `第${index + 1}段。${'林舟核对候车时刻，顾棠在门口等待。'.repeat(80)}`
  ).join('\n\n'),
  createOnly: true,
};
const workbenchTask = { chapterNo: 2, goal: '重新核对晚班时刻表', pov: '第三人称' };

function configureBase(raw) {
  assert.ok(raw, 'AQ_SMOKE_BASE_URL is required');
  const base = new URL(raw);
  assert.equal(base.protocol, 'http:');
  assert.ok(
    ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname),
    'Use the isolated loopback Nginx port'
  );
  assert.ok(
    base.port &&
      base.pathname === '/' &&
      !base.search &&
      !base.hash &&
      !base.username &&
      !base.password
  );
  return base;
}

export function createClient(base) {
  async function send(path, { method = 'GET', token, body, timeout = 20000 } = {}) {
    return fetch(new URL(path, base), {
      method,
      redirect: 'error',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
  }
  async function json(path, { status = 200, ...options } = {}) {
    const response = await send(path, options);
    assert.equal(response.status, status, `${options.method ?? 'GET'} ${path}`);
    assert.match(
      response.headers.get('Content-Type') ?? '',
      /^application\/json/i,
      `${path} JSON response`
    );
    return response.json();
  }
  async function data(path, options) {
    const response = await json(path, options);
    assert.equal(response.code, 0, `${path} success envelope`);
    return response.data;
  }
  async function stream(path, token, body) {
    const response = await send(path, { method: 'POST', token, body, timeout: 45000 });
    assert.equal(response.status, 200, `POST ${path}`);
    assert.match(
      response.headers.get('Content-Type') ?? '',
      /^text\/event-stream/i,
      `${path} SSE response`
    );
    return requireTerminalEvents(await response.text(), path);
  }
  return { send, json, data, stream };
}

export function requireTerminalEvents(text, path) {
  const events = text
    .split(/\r?\n\r?\n/)
    .map((frame) =>
      frame
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
    )
    .filter(Boolean)
    .map((frame) => JSON.parse(frame));
  assert.ok(!events.some(({ event }) => event === 'error'), `${path} returned an SSE error`);
  assert.equal(events.at(-1)?.event, 'end', `${path} missing SSE end`);
  return events;
}

function projectPath(id) {
  assert.equal(typeof id, 'string', 'Expected a persisted project ID');
  assert.ok(id.length > 0);
  return `/api/projects/${encodeURIComponent(id)}`;
}

export async function login(api, email, password, role) {
  const auth = await api.data('/api/auth/login', {
    method: 'POST',
    status: 201,
    body: { email, password },
  });
  assert.ok(auth.accessToken && auth.user?.id, 'Login must return an access token and user');
  const me = await api.data('/api/auth/me', { token: auth.accessToken });
  assert.equal(me.email, email, 'Authenticated account email');
  assert.equal(me.id, auth.user.id, 'Authenticated account ID');
  assert.equal(me.id, `aq-smoke-${role}`, 'Expected a seeded deployment smoke account');
  return { token: auth.accessToken, id: me.id };
}

async function verifyReady(api) {
  const ready = await api.data('/ready');
  assert.equal(ready.status, 'ready', 'API readiness');
  assert.equal(ready.checks?.workspace, 'ok', 'Workspace initialization');
  assert.equal(ready.checks?.postgresql, 'ok', 'PostgreSQL readiness');
}

async function verifyLiveness(api) {
  const response = await api.json('/health');
  assert.equal((response.data ?? response).status, 'ok', 'API liveness');
}

async function verifySavedChapter(api, project, token, versionId) {
  const chapters = `${project}/knowledge/chapters`;
  const { chapters: saved } = await api.data(`${project}/knowledge`, { token });
  assert.equal(saved.length, 1, 'Smoke project must retain exactly the submitted formal chapter');
  assert.equal(saved[0]?.chapterNo, chapter.chapterNo, 'Saved display number');
  assert.equal(saved[0]?.title, chapter.title, 'Saved chapter title');
  assert.ok(
    saved[0]?.content === chapter.content,
    'Saved chapter body differs from the submission'
  );
  const versions = await api.data(`${chapters}/1/versions`, { token });
  assert.equal(versions.length, 1, 'Exactly one submitted chapter version should be visible');
  const id = versions[0]?.id;
  assert.ok(id, 'The saved chapter version has no ID');
  if (versionId) assert.equal(id, versionId, 'Version ID after restart');
  const version = await api.data(`${chapters}/1/versions/${encodeURIComponent(id)}`, { token });
  assert.ok(version.content === chapter.content, 'Saved history differs from the submission');
  return id;
}

async function verifyWorkbench(api, project, projectId, users) {
  const { owner, editor, viewer, outsider } = users;
  const context = `${project}/context`;
  const prepare = { chapterNo: 2, selectedEventIds: [] };
  const preview = { projectId, chapterNo: 1, prompt: '候车时刻', retrievalMode: 'structured_only' };
  const outline = `${project}/write/outline`;
  const draftPath = '/api/generate/draft';
  const draftRequest = {
    projectId,
    confirmedOutlineText: '用于验证授权的合成大纲',
    task: workbenchTask,
  };

  for (const [path, method, body] of [
    [context, 'GET'],
    ['/api/preview-retrieval', 'POST', preview],
  ]) {
    await api.json(path, { method, body, status: 401 });
    await api.json(path, { method, body, token: outsider.token, status: 404 });
  }
  for (const [path, body] of [
    [context, prepare],
    [outline, workbenchTask],
    [draftPath, draftRequest],
  ]) {
    await api.json(path, { method: 'POST', body, status: 401 });
    for (const reader of [viewer, outsider]) {
      await api.json(path, { method: 'POST', body, token: reader.token, status: 404 });
    }
  }

  const snapshot = await api.json(context, { token: viewer.token });
  assert.ok(
    snapshot.chapters.some(({ chapterNo, title }) => chapterNo === 1 && title === chapter.title),
    'Viewer context is missing the saved chapter'
  );
  const retrieval = await api.json('/api/preview-retrieval', {
    method: 'POST',
    token: viewer.token,
    body: preview,
  });
  assert.ok(
    Array.isArray(retrieval.items) && Number.isFinite(retrieval.tokenBudget),
    'Preview must preserve the retrieval response'
  );
  await api.json(context, {
    method: 'POST',
    token: editor.token,
    body: { ...prepare, chapters: [] },
    status: 400,
  });
  const prepared = await api.json(context, { method: 'POST', token: editor.token, body: prepare });
  assert.equal(prepared.ok, true, 'Editor context preparation');
  const outlineFrames = await api.stream(outline, editor.token, workbenchTask);
  const { outlineText, outlineId, traceId } = outlineFrames.at(-1);
  assert.ok(
    outlineText?.includes('林舟核对晚班时刻') && outlineId && traceId,
    'Outline SSE result'
  );
  const draftFrames = await api.stream(draftPath, owner.token, {
    ...draftRequest,
    confirmedOutlineText: outlineText,
    outlineId,
    outlineTraceId: traceId,
  });
  const draft = draftFrames.at(-1);
  assert.ok(
    draftFrames.some(({ event }) => event === 'content'),
    'Draft SSE content'
  );
  assert.equal(draft.contentSafety?.blocked, false, 'Neutral draft should pass content safety');
  assert.ok(draft.contentSafety?.finalText?.includes('林舟抄下晚班时刻'), 'Draft SSE result');
  console.log('Workbench permissions and outline/draft SSE passed');
}

function sessionPath(project) {
  return `${project}/knowledge/chapters/1/optimize/segment-review`;
}

async function beforeRestart(api, statePath) {
  const password = process.env.AQ_SMOKE_PASSWORD;
  assert.ok(password, 'AQ_SMOKE_PASSWORD is required');
  await verifyLiveness(api);
  await verifyReady(api);
  const owner = await login(
    api,
    process.env.AQ_SMOKE_EMAIL ?? 'owner@deployment-smoke.invalid',
    password,
    'owner'
  );
  assert.deepEqual(
    await api.data('/api/projects', { token: owner.token }),
    [],
    'Expected an empty fixture account'
  );
  const created = await api.data('/api/projects', {
    method: 'POST',
    status: 201,
    token: owner.token,
    body: { name: `Deployment smoke ${randomUUID()}`, description: '隔离部署验收的合成项目' },
  });
  const projectId = created.id;
  const project = projectPath(projectId);
  const workspace = await api.data(`${project}/workspace`, { token: owner.token });
  assert.deepEqual(workspace.knowledge.chapters, [], 'Expected a new empty workspace');
  await api.data(`${project}/knowledge/chapters`, {
    method: 'POST',
    status: 201,
    token: owner.token,
    body: chapter,
  });
  const versionId = await verifySavedChapter(api, project, owner.token);
  console.log('Default Nginx login, empty workspace, chapter and history passed');

  const editor = await login(api, 'editor@deployment-smoke.invalid', password, 'editor');
  const viewer = await login(api, 'viewer@deployment-smoke.invalid', password, 'viewer');
  const outsider = await login(api, 'outsider@deployment-smoke.invalid', password, 'outsider');
  for (const [user, role] of [
    [editor, 'editor'],
    [viewer, 'viewer'],
  ]) {
    await api.data(`${project}/members`, {
      method: 'POST',
      status: 201,
      token: owner.token,
      body: { userId: user.id, role },
    });
  }
  await verifyWorkbench(api, project, projectId, { owner, editor, viewer, outsider });

  const frames = await api.stream(`${sessionPath(project)}/stream`, owner.token, {
    action: 'start',
    instruction: '保持候车场景和人物动作，调整句子衔接',
    clientRequestId: randomUUID(),
  });
  assert.ok(
    frames.some(({ event }) => event === 'content'),
    'Initial segment must stream content'
  );
  const first = frames.at(-1).data;
  assert.ok(
    first?.id && Number.isInteger(first.revision) && first.pending?.includes('时刻表'),
    'Initial segment receipt'
  );
  assert.ok(first.segmentTotal > 1, 'Fixture must produce multiple segments');
  const stored = await api.data(sessionPath(project), { token: owner.token });
  assert.equal(stored.id, first.id, 'Stored review session');
  assert.equal(stored.revision, first.revision, 'Stored review revision');
  assert.equal(stored.pending, first.pending, 'Stored pending segment');
  await writeFile(statePath, JSON.stringify({ projectId, token: owner.token, versionId, first }), {
    mode: 0o600,
    flag: 'wx',
  });
  console.log('Initial segment streamed and committed');
}

async function afterRestart(api, { projectId, token, versionId, first }) {
  await verifyLiveness(api);
  await verifyReady(api);
  const project = projectPath(projectId);
  await verifySavedChapter(api, project, token, versionId);
  const endpoint = sessionPath(project);
  const restored = await api.data(endpoint, { token });
  assert.equal(restored.id, first.id, 'Restored session ID');
  assert.equal(restored.revision, first.revision, 'Restored revision');
  assert.equal(restored.pending, first.pending, 'Restored pending segment');
  assert.deepEqual(restored.confirmed, first.confirmed, 'Restored confirmed segments');
  const frames = await api.stream(`${endpoint}/stream`, token, {
    action: 'continue',
    sessionId: restored.id,
    revision: restored.revision,
    expectedIndex: restored.confirmed.length,
    text: restored.pending,
    changes: restored.changes ?? [],
    stateUnknown: restored.stateKnown !== true,
    clientRequestId: randomUUID(),
  });
  assert.ok(
    frames.some(({ event }) => event === 'content'),
    'Continued segment must stream content'
  );
  const continued = frames.at(-1).data;
  assert.equal(continued.id, first.id, 'Continued session ID');
  assert.ok(continued.revision > restored.revision, 'Continued review must advance the revision');
  assert.deepEqual(continued.confirmed, [...restored.confirmed, restored.pending]);
  assert.ok(continued.pending?.includes('第2栏'), 'Continued review must include the next draft');
  const stored = await api.data(endpoint, { token });
  assert.equal(stored.revision, continued.revision, 'Continued revision must be committed');
  assert.equal(stored.pending, continued.pending, 'Continued draft must be committed');
  await verifySavedChapter(api, project, token, versionId);
  console.log('API restart preserved chapter history and the segment review continued');
}

async function verifyUnavailable(api, { projectId, token }, dependency) {
  await verifyLiveness(api);
  const probe = await api.json('/ready', { status: 503 });
  const write = await api.json(`${projectPath(projectId)}/knowledge/chapters`, {
    method: 'POST',
    token,
    status: 503,
    body: { ...chapter, chapterNo: 2 },
  });
  for (const failure of [probe, write]) {
    assert.equal(
      failure.error,
      'API_NOT_READY',
      'A readiness failure must retain its error identifier'
    );
    assert.ok(failure.msg?.includes(dependency), `Readiness did not identify ${dependency}`);
  }
  console.log('API stayed live, reported unready, and refused the affected formal write');
}

async function main(command) {
  const api = createClient(configureBase(process.env.AQ_SMOKE_BASE_URL));
  if (command === 'ready') return verifyReady(api);
  const statePath = process.env.AQ_SMOKE_STATE_PATH;
  assert.ok(statePath, 'AQ_SMOKE_STATE_PATH is required');
  if (command === 'before-restart') return beforeRestart(api, statePath);
  if (!['after-restart', 'postgres-outage', 'workspace-init-failure'].includes(command)) {
    throw new Error(
      'Use ready, before-restart, after-restart, postgres-outage, or workspace-init-failure'
    );
  }
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  if (command === 'after-restart') return afterRestart(api, state);
  return verifyUnavailable(api, state, command === 'postgres-outage' ? 'postgresql' : 'workspace');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).catch((error) => {
    console.error(`Deployment smoke failed (${process.argv[2] ?? 'no phase'}): ${error.message}`);
    process.exitCode = 1;
  });
}
