import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createClient, login } from './deployment-smoke-http.mjs';
import {
  chapterText,
  lighthouseFirstVersion,
  lighthouseQuery,
  lighthouseSecondVersion,
  lighthouseTitle,
  stationText,
  stationTitle,
} from './fixtures/deployment-smoke-retrieval-corpus.mjs';

const qdrantOrigin = 'http://qdrant:6333';

async function waitForPublication(api, token, id, expectedVersion) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const doc = await api.data(`/api/documents/${encodeURIComponent(id)}`, { token });
    assert.notEqual(doc.indexStatus, 'failed', 'Fixture document indexing failed');
    if (doc.indexStatus === 'completed' && doc.publishedIndexVersion === expectedVersion) {
      assert.ok(doc.publishedIndexAttemptId, 'Expected a versioned publication');
      return doc;
    }
    await delay(350);
  }
  throw new Error('Fixture document did not publish before the smoke deadline');
}

async function qdrantRequest(path, method, body) {
  const response = await fetch(qdrantOrigin + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  assert.ok(response.ok, `Qdrant fixture request failed with HTTP ${response.status}`);
  return (await response.json()).result;
}

function documentEvidence(preview) {
  return preview.items.filter(({ pool }) => pool === 'persona_card' || pool === 'other_docs');
}

async function main() {
  assert.equal(process.env.AQ_DEPLOYMENT_SMOKE, '1', 'Run only in the isolated deployment smoke');
  assert.equal(process.env.API_BASE_URL, 'http://api:3000');
  assert.equal(process.env.QDRANT_URL, qdrantOrigin);
  const password = process.env.AQ_SMOKE_PASSWORD;
  assert.ok(password, 'Isolated account password is required');
  const api = createClient(new URL('http://nginx'));
  const owner = await login(api, 'owner@deployment-smoke.invalid', password, 'owner');
  const outsider = await login(api, 'outsider@deployment-smoke.invalid', password, 'outsider');
  const { token } = owner;

  function createProject(name) {
    return api.data('/api/projects', { method: 'POST', status: 201, token, body: { name } });
  }
  async function createDocument(projectId, title, content) {
    const doc = await api.data(`/api/projects/${projectId}/documents`, {
      method: 'POST',
      status: 201,
      token,
      body: { title, content, docType: 'world_setting' },
    });
    return waitForPublication(api, token, doc.id, doc.version);
  }

  const project = await createProject('AQ-425 固定召回语料');
  const chapterPath = `/api/projects/${project.id}/knowledge/chapters`;
  await api.data(chapterPath, {
    method: 'POST',
    status: 201,
    token,
    body: { chapterNo: 1, title: '航标', content: chapterText },
  });
  const structured = await api.data(`${chapterPath}/1/structured-info/parse`, {
    method: 'POST',
    status: 201,
    token,
    body: { mode: 'chapter' },
  });
  assert.equal(structured.structuredInfo.matchingText, lighthouseTitle);
  const [lighthouse, station] = await Promise.all([
    createDocument(project.id, lighthouseTitle, lighthouseFirstVersion),
    createDocument(project.id, stationTitle, stationText),
  ]);
  assert.notEqual(lighthouse.id, station.id);

  async function preview(chapterNo, retrievalMode, actor = owner, status = 200) {
    return api.json('/api/preview-retrieval', {
      method: 'POST',
      status,
      token: actor.token,
      body: { projectId: project.id, chapterNo, prompt: lighthouseQuery, retrievalMode },
    });
  }
  function assertOneMatch(result, mode) {
    assert.equal(result.retrievalStatus, 'matched');
    assert.equal(result.retrievalMode, mode);
    assert.deepEqual(result.vectorDocumentIds, [lighthouse.id], `${mode} vector hits`);
    assert.deepEqual(result.mergedDocumentIds, [lighthouse.id], `${mode} merged hits`);
    assert.deepEqual(
      documentEvidence(result).map(({ id }) => id),
      [lighthouse.id]
    );
  }

  const vector = await preview(1, 'vector_only');
  assertOneMatch(vector, 'vector');
  assert.match(documentEvidence(vector)[0].preview, /黄色信号/);
  assert.deepEqual(vector.titleMatchedDocumentIds, []);
  const hybrid = await preview(1, 'auto');
  assertOneMatch(hybrid, 'hybrid');
  assert.deepEqual(hybrid.titleMatchedDocumentIds, [lighthouse.id], 'hybrid title hits');
  assert.deepEqual(hybrid.dualHitDocumentIds, [lighthouse.id], 'hybrid dual hits');
  const fallback = await preview(2, 'auto');
  assertOneMatch(fallback, 'vector');
  assert.deepEqual(fallback.titleMatchedDocumentIds, []);

  const updated = await api.data(`/api/documents/${lighthouse.id}`, {
    method: 'PUT',
    token,
    body: { content: lighthouseSecondVersion },
  });
  const current = await waitForPublication(api, token, lighthouse.id, updated.version);
  assert.notEqual(current.publishedIndexAttemptId, lighthouse.publishedIndexAttemptId);
  const otherProject = await createProject('AQ-425 外部项目语料');
  await createDocument(otherProject.id, lighthouseTitle, '北湾灯塔。另一项目的资料。');
  const collection = `/collections/aq_${project.id}_chunks/points`;
  const wrongPoints = [
    {
      projectId: project.id,
      attemptId: lighthouse.publishedIndexAttemptId,
      content: '北湾灯塔退休版本哨兵',
    },
    {
      projectId: otherProject.id,
      attemptId: current.publishedIndexAttemptId,
      content: '北湾灯塔跨项目哨兵',
    },
  ].map(({ projectId, attemptId, content }, index) => ({
    id: randomUUID(),
    vector: [1, 0, 0],
    payload: {
      project_id: projectId,
      document_id: lighthouse.id,
      index_attempt_id: attemptId,
      doc_type: 'world_doc',
      chunk_id: `aq-425-sentinel-${index}`,
      docTitle: lighthouseTitle,
      embedding: [1, 0, 0],
      content,
    },
  }));
  await qdrantRequest(`${collection}?wait=true`, 'PUT', { points: wrongPoints });
  const unfiltered = await qdrantRequest(`${collection}/search`, 'POST', {
    vector: [1, 0, 0],
    limit: 2,
    with_payload: false,
    filter: { must: [{ key: 'document_id', match: { value: lighthouse.id } }] },
  });
  assert.deepEqual(
    new Set(unfiltered.map(({ id }) => id)),
    new Set(wrongPoints.map(({ id }) => id))
  );
  const scoped = await preview(1, 'vector_only');
  assertOneMatch(scoped, 'vector');
  assert.match(documentEvidence(scoped)[0].preview, /蓝色灯号/);
  assert.doesNotMatch(JSON.stringify(scoped), /黄色信号|退休版本哨兵|跨项目哨兵/);
  await preview(1, 'vector_only', outsider, 404);

  console.log(
    JSON.stringify(
      {
        suite: 'deployment_live_retrieval',
        corpus: 'deployment-smoke-retrieval-v1',
        result: 'pass',
        checks: [
          'pure vector hit excludes distractor',
          'hybrid title and vector hits deduplicate',
          'missing structured text falls back to vectors',
          'retired versions and other projects are excluded',
          'unrelated member cannot retrieve project evidence',
        ],
      },
      null,
      2
    )
  );
}

main().catch((error) => {
  console.error(`Live retrieval smoke failed: ${error.message}`);
  process.exitCode = 1;
});
