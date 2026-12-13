import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import {
  chapterText,
  lighthouseTitle,
  smokeEmbedding,
} from './deployment-smoke-retrieval-corpus.mjs';

function sendJson(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('Fixture request is too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function scriptedCompletion(messages) {
  const prompt = messages
    ?.filter(({ role, content }) => role === 'user' && typeof content === 'string')
    .map(({ content }) => content)
    .join('\n');
  if (prompt?.includes('信息抽取器') && prompt.includes(chapterText)) {
    return {
      task: 'retrieval-structure',
      text: JSON.stringify({ matchingText: lighthouseTitle, keywords: [lighthouseTitle] }),
    };
  }
  if (prompt?.includes('<chapter-original-with-segments>')) {
    const indices = [
      ...new Set(
        [...prompt.matchAll(/<segment index="(\d+)" paragraphs=/g)].map((match) => Number(match[1]))
      ),
    ];
    if (indices.length === 0) throw new Error('Plot fixture is missing its segment boundaries');
    return {
      task: 'plot-context',
      text: JSON.stringify({
        chapterSynopsis: '林舟将候车时刻写在纸上，顾棠在门口等候。',
        segments: indices.map((segmentIndex) => ({
          segmentIndex,
          plotChecklist: ['保留林舟核对候车时刻的动作'],
        })),
      }),
    };
  }
  if (prompt?.includes('<segment-original>')) {
    const segment = /当前正在生成第\s+(\d+)\//.exec(prompt)?.[1] ?? '1';
    return {
      task: 'segment-draft',
      text: `林舟将时刻表贴在门边，顾棠看清第${segment}栏后来到候车室。\n<continuity-state>{"changes":[]}</continuity-state>`,
    };
  }
  if (prompt?.includes('<chapter-outline>')) {
    return {
      task: 'workbench-draft',
      text: '林舟抄下晚班时刻。顾棠推开候车室的门，将新写的纸条放在桌角。',
    };
  }
  if (prompt?.includes('<writing-task>')) {
    return {
      task: 'workbench-outline',
      text: '一、林舟核对晚班时刻。\n二、顾棠把消息送进候车室。\n三、两人约定在第二天重新张贴时刻表。',
    };
  }
  throw new Error('Unrecognized deployment smoke prompt');
}

function sendCompletion(response, request, text) {
  const id = 'aq-deployment-smoke-completion';
  const usage = { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 };
  if (request.stream !== true) {
    return sendJson(response, 200, {
      id,
      model: request.model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage,
    });
  }
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const chunk = (delta, finishReason) =>
    `data: ${JSON.stringify({
      id,
      model: request.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...(finishReason ? { usage } : {}),
    })}\n\n`;
  response.write(chunk({ content: text }, null));
  response.end(`${chunk({}, 'stop')}data: [DONE]\n\n`);
}

export function createSmokeProvider() {
  const calls = [];
  return createServer(async (request, response) => {
    if (request.method === 'GET' && request.url === '/health') {
      return sendJson(response, 200, { status: 'ok' });
    }
    if (request.method === 'GET' && request.url === '/__smoke/calls') {
      return sendJson(response, 200, { calls });
    }
    if (request.method !== 'POST')
      return sendJson(response, 404, { error: 'Unknown fixture route' });

    try {
      if (request.url === '/v1/embeddings') {
        const { input } = await readJson(request);
        if (!Array.isArray(input) || input.some((text) => typeof text !== 'string')) {
          throw new Error('Expected a batch of synthetic embedding input');
        }
        calls.push({ task: 'embedding' });
        return sendJson(response, 200, {
          data: input.map((text, index) => ({ index, embedding: smokeEmbedding(text) })),
          usage: { prompt_tokens: input.length },
        });
      }
      if (request.url === '/v1/chat/completions') {
        const body = await readJson(request);
        const { task, text } = scriptedCompletion(body.messages);
        calls.push({ task });
        return sendCompletion(response, body, text);
      }
      return sendJson(response, 404, { error: 'Unknown fixture route' });
    } catch (error) {
      calls.push({ task: 'invalid-request' });
      return sendJson(response, 400, { error: error.message });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createSmokeProvider().listen(3003, '0.0.0.0');
}
