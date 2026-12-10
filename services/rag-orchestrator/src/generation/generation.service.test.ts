import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLlmMessages,
  buildSystemMessage,
  buildUserMessage,
} from './generation-prompt-assembler';
import { GLOBAL_SYSTEM_DEFAULT_TEXT, isLegacySingleUserPrompt } from './system-prompt.util';
import { GenerationService, isUtilityGenerationTruncated } from './generation.service';

it('keeps a long chapter ending in the persona extraction prompt', () => {
  const prompt = GenerationService.prototype.buildChapterPersonaStatesExtractPrompt({
    chapterNo: 106,
    content: `林策披黑袍进门。${'旧场景。'.repeat(6_500)}林策脱下黑袍，只穿里衣出了门。`,
    personas: [{ name: '林策', profile: '平时披黑袍', state: '着装：黑袍' }],
  });
  assert.match(prompt, /林策披黑袍进门/);
  assert.match(prompt, /林策脱下黑袍，只穿里衣出了门/);
  assert.match(prompt, /最后确认的状态/);
});

describe('isLegacySingleUserPrompt', () => {
  it('defaults to false', () => {
    const prev = process.env.LLM_PROMPT_LEGACY_SINGLE_USER;
    try {
      delete process.env.LLM_PROMPT_LEGACY_SINGLE_USER;
      assert.equal(isLegacySingleUserPrompt(), false);
    } finally {
      if (prev === undefined) {
        delete process.env.LLM_PROMPT_LEGACY_SINGLE_USER;
      } else {
        process.env.LLM_PROMPT_LEGACY_SINGLE_USER = prev;
      }
    }
  });

  it('enables legacy mode when set to 1', () => {
    const prev = process.env.LLM_PROMPT_LEGACY_SINGLE_USER;
    try {
      process.env.LLM_PROMPT_LEGACY_SINGLE_USER = '1';
      assert.equal(isLegacySingleUserPrompt(), true);
    } finally {
      if (prev === undefined) {
        delete process.env.LLM_PROMPT_LEGACY_SINGLE_USER;
      } else {
        process.env.LLM_PROMPT_LEGACY_SINGLE_USER = prev;
      }
    }
  });
});

describe('generation prompt assembly', () => {
  const baseContext = {
    systemPromptText: '项目规则：第三人称',
    taskSystemPrompt: '任务约束：只输出优化方案',
    narrativeContext: '【大纲】主角赴京',
    retrievedEvidence: 'chunk-1 京城设定',
  };

  it('buildUserMessage excludes system instructions', () => {
    const user = buildUserMessage(baseContext, '请优化本章');
    assert.doesNotMatch(user, /【系统指令】/);
    assert.match(user, /【参考上下文】[\s\S]*【大纲】主角赴京/);
    assert.match(user, /【检索证据】[\s\S]*chunk-1 京城设定/);
    assert.match(user, /【任务输入】\n请优化本章/);
  });

  it('buildUserMessage inserts style sample block before user demand', () => {
    const user = buildUserMessage(
      {
        ...baseContext,
        styleSampleBlock: '【文风参照】\n<style-sample scene="dialogue">\n示例\n</style-sample>',
      },
      '请优化本章'
    );
    const styleIndex = user.indexOf('【文风参照】');
    const demandIndex = user.indexOf('【任务输入】');
    assert.ok(styleIndex >= 0 && demandIndex > styleIndex);
    assert.match(user, /【检索证据】[\s\S]*【文风参照】[\s\S]*【任务输入】/);
  });

  it('buildSystemMessage merges global, project, and task layers', () => {
    const system = buildSystemMessage(baseContext);
    assert.match(system, new RegExp(GLOBAL_SYSTEM_DEFAULT_TEXT));
    assert.match(system, /项目规则：第三人称/);
    assert.match(system, /任务约束：只输出优化方案/);
  });

  it('buildLlmMessages returns system and user roles by default', () => {
    const prev = process.env.LLM_PROMPT_LEGACY_SINGLE_USER;
    try {
      delete process.env.LLM_PROMPT_LEGACY_SINGLE_USER;
      const messages = buildLlmMessages(baseContext, '请优化本章');
      assert.equal(messages.length, 2);
      assert.equal(messages[0]?.role, 'system');
      assert.match(messages[0]?.content ?? '', /任务约束：只输出优化方案/);
      assert.equal(messages[1]?.role, 'user');
      assert.doesNotMatch(messages[1]?.content ?? '', /【系统指令】/);
    } finally {
      if (prev === undefined) {
        delete process.env.LLM_PROMPT_LEGACY_SINGLE_USER;
      } else {
        process.env.LLM_PROMPT_LEGACY_SINGLE_USER = prev;
      }
    }
  });

  it('buildLlmMessages falls back to single user message in legacy mode', () => {
    const prev = process.env.LLM_PROMPT_LEGACY_SINGLE_USER;
    try {
      process.env.LLM_PROMPT_LEGACY_SINGLE_USER = '1';
      const messages = buildLlmMessages(baseContext, '请优化本章');
      assert.equal(messages.length, 1);
      assert.equal(messages[0]?.role, 'user');
      assert.match(messages[0]?.content ?? '', /【系统指令】/);
      assert.match(messages[0]?.content ?? '', /【任务输入】\n请优化本章/);
    } finally {
      if (prev === undefined) {
        delete process.env.LLM_PROMPT_LEGACY_SINGLE_USER;
      } else {
        process.env.LLM_PROMPT_LEGACY_SINGLE_USER = prev;
      }
    }
  });
});

describe('chapter summary refine prompt', () => {
  it('keeps passed fields and only asks to shorten the over-limit one', () => {
    const service = new GenerationService();
    const prompt = service.buildChapterSummaryRefinePrompt({
      chapterNo: 3,
      title: '旧仓库',
      content: '正文',
      originalSummary: '情节：很长的情节\n人物：沈砚（受伤）\n未收线：蓝铜钥匙在涨潮时试开失败',
      retryFields: ['plot'],
    });
    assert.match(prompt, /需要精简的栏位：情节/);
    assert.match(prompt, /人物：沈砚（受伤）/);
    assert.match(prompt, /蓝铜钥匙在涨潮时试开失败/);
    assert.match(prompt, /不得增减行、改标签/);
  });

  it('states the per-field character limit of each field to shorten', () => {
    const service = new GenerationService();
    const prompt = service.buildChapterSummaryRefinePrompt({
      chapterNo: 3,
      title: '旧仓库',
      content: '正文',
      originalSummary: '情节：很长的情节\n人物：沈砚（受伤）\n未收线：很长很长',
      retryFields: ['plot', 'openThreads'],
    });
    assert.match(prompt, /情节：不超过 200 字/);
    assert.match(prompt, /未收线：不超过 240 字/);
    assert.doesNotMatch(prompt, /人物：不超过/);
    assert.match(prompt, /其余栏位逐字保留/);
  });
});

it('length finish reason means truncated even without usage data', () => {
  assert.equal(isUtilityGenerationTruncated({ finishReason: 'length' }, 1024), true);
  assert.equal(isUtilityGenerationTruncated({ finishReason: 'stop' }, 1024), false);
  assert.equal(isUtilityGenerationTruncated({ usage: { completionTokens: 1024 } }, 1024), true);
});
