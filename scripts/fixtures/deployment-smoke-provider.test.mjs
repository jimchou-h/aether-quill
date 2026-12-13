import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { requireTerminalEvents } from '../deployment-smoke-http.mjs';
import { createSmokeProvider } from './deployment-smoke-provider.mjs';

test('Synthetic provider supports the deployment smoke model and embedding protocols', async (t) => {
  const server = createSmokeProvider().listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });
  const host = `http://127.0.0.1:${server.address().port}`;
  const post = (path, data) =>
    fetch(`${host}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(5000),
    });
  const complete = (content, stream = false) =>
    post('/v1/chat/completions', {
      model: 'synthetic',
      stream,
      messages: [{ role: 'user', content }],
    });
  assert.equal((await fetch(`${host}/health`)).status, 200);
  const embedding = await post('/v1/embeddings', { input: ['候车', '时刻表'] });
  assert.deepEqual((await embedding.json()).data, [
    { index: 0, embedding: [1, 0, 0] },
    { index: 1, embedding: [1, 0, 0] },
  ]);

  const plot = await complete(
    [
      '<chapter-original-with-segments>',
      '<segment index="1" paragraphs="1-2">前两段</segment>',
      '<segment index="2" paragraphs="3-4">后两段</segment>',
      '</chapter-original-with-segments>',
    ].join('\n'),
    true
  );
  assert.match(plot.headers.get('Content-Type'), /^text\/event-stream/);
  const frames = (await plot.text())
    .trim()
    .split('\n\n')
    .map((line) => line.slice(6));
  const outline = JSON.parse(JSON.parse(frames[0]).choices[0].delta.content);
  assert.deepEqual(
    outline.segments.map(({ segmentIndex }) => segmentIndex),
    [1, 2]
  );
  assert.equal(JSON.parse(frames[1]).choices[0].finish_reason, 'stop');
  assert.equal(frames[2], '[DONE]');

  const segment = await complete(
    '当前正在生成第 2/3 段。\n<segment-original>候车</segment-original>'
  );
  assert.match((await segment.json()).choices[0].message.content, /第2栏.*\n<continuity-state>/);
  assert.ok((await complete('<writing-task>大纲</writing-task>')).ok);
  assert.ok((await complete('<chapter-outline>已确认的大纲</chapter-outline>')).ok);
  assert.equal((await complete('Unexpected prompt')).status, 400);
});

test('Smoke SSE requires a successful terminal event and ignores keepalive frames', () => {
  const stream =
    ': keepalive\r\n\r\ndata: {"event":"content","data":"合成"}\r\n\r\ndata: {"event":"end"}\r\n\r\n';
  assert.deepEqual(
    requireTerminalEvents(stream, '/stream').map(({ event }) => event),
    ['content', 'end']
  );
  assert.throws(
    () => requireTerminalEvents('data: {"event":"content"}\n\n', '/stream'),
    /missing SSE end/
  );
  assert.throws(
    () => requireTerminalEvents('data: {"event":"error"}\n\ndata: {"event":"end"}\n\n', '/stream'),
    /returned an SSE error/
  );
});

test('Smoke readiness CLI exits nonzero for an unavailable PostgreSQL dependency', async (t) => {
  let ready = true;
  const server = createServer((request, response) => {
    assert.equal(request.url, '/ready');
    response.writeHead(ready ? 200 : 503, { 'Content-Type': 'application/json' });
    response.end(
      JSON.stringify(
        ready
          ? { code: 0, data: { status: 'ready', checks: { workspace: 'ok', postgresql: 'ok' } } }
          : { code: 1500, error: 'API_NOT_READY', msg: 'API not ready: postgresql' }
      )
    );
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const script = fileURLToPath(new URL('../deployment-smoke-http.mjs', import.meta.url));
  const env = {
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    AQ_SMOKE_BASE_URL: `http://127.0.0.1:${server.address().port}`,
  };
  const probe = () =>
    promisify(execFile)(process.execPath, [script, 'ready'], { env, timeout: 5000 });
  await probe();
  ready = false;
  await assert.rejects(probe(), (error) => error.code === 1 && /503 !== 200/.test(error.stderr));
});

test('Synthetic account seeding refuses a database other than the isolated Compose fixture', async () => {
  const seed = fileURLToPath(new URL('./deployment-smoke-seed.cjs', import.meta.url));
  await assert.rejects(
    promisify(execFile)(process.execPath, [seed], {
      env: {
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        AQ_DEPLOYMENT_SMOKE: '1',
        DATABASE_URL: 'postgresql://aq_smoke:fixture@127.0.0.1:1/aq_deployment_smoke',
        AQ_SMOKE_PASSWORD: 'synthetic-password',
      },
      timeout: 5000,
    }),
    (error) => error.code === 1 && /account seeding failed/.test(error.stderr)
  );
});
