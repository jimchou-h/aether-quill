import { BadRequestException } from '@nestjs/common';

type Input = Record<string, unknown>;

const previewModes = new Set(['auto', 'structured_only', 'vector_only', 'hybrid']);

function objectInput(input: unknown): Input {
  return input && typeof input === 'object' && !Array.isArray(input) ? (input as Input) : {};
}

function optionalText(input: unknown, name: string): string | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== 'string') throw new BadRequestException(`${name} 必须是字符串`);
  return input;
}

function positiveInteger(input: unknown, name: string): number | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 1) {
    throw new BadRequestException(`${name} 必须是正整数`);
  }
  return input;
}

function textList(input: unknown, name: string): string[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || !input.every((value) => typeof value === 'string')) {
    throw new BadRequestException(`${name} 必须是字符串数组`);
  }
  return input;
}

function optionalBoolean(input: unknown, name: string): boolean | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== 'boolean') throw new BadRequestException(`${name} 必须是布尔值`);
  return input;
}

function temperature(input: unknown): number | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== 'number' || !Number.isFinite(input) || input < 0 || input > 2) {
    throw new BadRequestException('temperature 必须是 0 到 2 之间的数值');
  }
  return input;
}

function defined(input: Input): Input {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

function authorTask(input: unknown) {
  const task = objectInput(input);
  return defined({
    chapterNo: positiveInteger(task.chapterNo, 'chapterNo'),
    goal: optionalText(task.goal, 'goal'),
    pov: optionalText(task.pov, 'pov'),
    mustInclude: textList(task.mustInclude, 'mustInclude'),
    avoid: textList(task.avoid, 'avoid'),
    targetWords: positiveInteger(task.targetWords, 'targetWords'),
    appearingCharacters: textList(task.appearingCharacters, 'appearingCharacters'),
    selectedEventIds: textList(task.selectedEventIds, 'selectedEventIds'),
    selectedEvidenceIds: textList(task.selectedEvidenceIds, 'selectedEvidenceIds'),
  });
}

function authorContext(input: unknown, outer?: Input): Input {
  const context = objectInput(input);
  const supplied = defined({
    chapterNo: positiveInteger(outer?.chapterNo ?? context.chapterNo, 'chapterNo'),
    goal: optionalText(outer?.goal ?? context.goal, 'goal'),
    pov: optionalText(outer?.pov ?? context.pov, 'pov'),
    mustInclude: textList(outer?.mustInclude ?? context.mustInclude, 'mustInclude'),
    avoid: textList(outer?.avoid ?? context.avoid, 'avoid'),
  });
  const task = authorTask(context.task);
  return Object.keys(task).length ? { ...supplied, task } : supplied;
}

export function workbenchProjectId(input: unknown): string {
  const value = typeof input === 'string' ? input.trim() : '';
  if (!value) throw new BadRequestException('projectId is required');
  return value;
}

export function inputProjectId(input: unknown): string {
  return workbenchProjectId(objectInput(input).projectId);
}

export function workbenchContextInput(input: unknown) {
  const context = objectInput(input);
  if (
    context !== input ||
    Object.keys(context).some((key) => key !== 'chapterNo' && key !== 'selectedEventIds')
  ) {
    throw new BadRequestException('上下文准备只接受目标章节和关系事件选择');
  }
  return {
    chapterNo: positiveInteger(context.chapterNo, 'chapterNo'),
    selectedEventIds: textList(context.selectedEventIds, 'selectedEventIds'),
  };
}

export function workbenchPreviewInput(input: unknown) {
  const body = objectInput(input);
  const retrievalMode = optionalText(body.retrievalMode, 'retrievalMode');
  if (retrievalMode && !previewModes.has(retrievalMode)) {
    throw new BadRequestException('无效的检索模式');
  }
  const extraContext = authorContext(body.extraContext, {
    goal: body.goal,
    pov: body.pov,
    mustInclude: body.mustInclude,
    avoid: body.avoid,
  });
  return defined({
    prompt: optionalText(body.prompt, 'prompt'),
    chapterNo: positiveInteger(body.chapterNo, 'chapterNo'),
    useStructuredKb: optionalBoolean(body.useStructuredKb, 'useStructuredKb'),
    retrievalMode,
    extraContext: Object.keys(extraContext).length ? extraContext : undefined,
  });
}

function evidenceItems(input: unknown, name: string, keys: readonly string[]) {
  if (input === undefined) return undefined;
  if (!Array.isArray(input)) throw new BadRequestException(`${name} 必须是数组`);
  return input.map((value) => {
    const item = objectInput(value);
    return Object.fromEntries(
      keys.filter((key) => Object.hasOwn(item, key)).map((key) => [key, item[key]])
    );
  });
}

export function workbenchGenerateInput(input: unknown) {
  const body = objectInput(input);
  const templateKey = optionalText(body.templateKey, 'templateKey');
  if (templateKey && templateKey !== 'write.chapter.outline') {
    throw new BadRequestException('该模板不支持通过工作台生成入口调用');
  }
  const prompt = optionalText(body.prompt, 'prompt');
  if (!prompt?.trim()) throw new BadRequestException('prompt is required');
  const context = authorContext(body.context);
  const selectedEventIds = textList(
    body.selectedEventIds ?? objectInput(objectInput(body.context).task).selectedEventIds,
    'selectedEventIds'
  );
  return {
    selectedEventIds,
    upstreamBody: defined({
      prompt,
      useSSE: optionalBoolean(body.useSSE, 'useSSE'),
      temperature: temperature(body.temperature),
      templateKey,
      context: Object.keys(context).length ? context : undefined,
      selectedEvidenceIds: textList(body.selectedEvidenceIds, 'selectedEvidenceIds'),
      operationId: optionalText(body.operationId, 'operationId'),
      operationType: optionalText(body.operationType, 'operationType'),
      phase: optionalText(body.phase, 'phase'),
    }),
  };
}

export function workbenchDraftInput(input: unknown) {
  const body = objectInput(input);
  const task = authorTask(body.task);
  const confirmedOutlineText = optionalText(body.confirmedOutlineText, 'confirmedOutlineText');
  if (!confirmedOutlineText?.trim()) {
    throw new BadRequestException({ code: 1321, message: 'confirmedOutlineText is required' });
  }
  const selectedEventIds = textList(
    body.selectedEventIds ?? task.selectedEventIds,
    'selectedEventIds'
  );
  const selectedEvidenceIds = textList(
    body.selectedEvidenceIds ?? task.selectedEvidenceIds,
    'selectedEvidenceIds'
  );
  return {
    selectedEventIds,
    upstreamBody: defined({
      task: defined({ ...task, selectedEventIds, selectedEvidenceIds }),
      confirmedOutlineText,
      temperature: temperature(body.temperature),
      outlineId: optionalText(body.outlineId, 'outlineId'),
      outlineTraceId: optionalText(body.outlineTraceId, 'outlineTraceId'),
      operationId: optionalText(body.operationId, 'operationId'),
      operationType: optionalText(body.operationType, 'operationType'),
      phase: optionalText(body.phase, 'phase'),
      citations: evidenceItems(body.citations, 'citations', ['sourceType', 'sourceId', 'snippet']),
      discussionSources: evidenceItems(body.discussionSources, 'discussionSources', [
        'chapterNo',
        'field',
        'kind',
        'fingerprint',
        'contentVersion',
        'semantic',
        'hits',
      ]),
    }),
  };
}
