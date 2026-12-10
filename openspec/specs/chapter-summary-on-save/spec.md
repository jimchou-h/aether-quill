# chapter-summary-on-save Specification

## Purpose

管理章节保存和改写时的摘要版本。作者可以修正并保存情节、人物与伏笔，后续正文保存和批量生成保留手动摘要，引用方根据摘要所据正文版本决定是否带入。

## Requirements

### Requirement: Preserve LLM summary when chapter content is saved

当正文保存时，系统 MUST 保留当前非空的 `llm` 或人工摘要及其来源和更新时间。当前摘要为规则摘要或缺失时，系统 MUST 按既有规则刷新正文摘录。常规章节优化应用及批量摘要生成 MUST 保留当前人工摘要。显式确认替换后的单章 AI 摘要遵循章节摘要模板和版本校验规则。

#### Scenario: LLM summary kept after content edit

- **WHEN** 已有非空的 AI 摘要，且作者修改并保存正文
- **THEN** 系统 MUST 保留现有摘要正文、来源和更新时间

#### Scenario: Fallback when no LLM summary

- **WHEN** 当前章节缺少摘要或仅有规则摘要，且章节正文发生变化
- **THEN** 系统 MUST 更新符合模板的规则摘要，记录 `fallback` 来源及摘要更新时间

#### Scenario: Unchanged content hash does not rewrite summary

- **WHEN** 保存时正文内容指纹与现有正文一致
- **THEN** 系统 MUST 保留现有摘要字段，标题编辑也遵循这一规则

#### Scenario: 正文保存、批量摘要和优化应用保留人工修改

- **WHEN** 作者修改并保存带人工摘要的章节正文、对该章运行批量摘要或应用正文优化结果
- **THEN** 系统 MUST 保留该章的人工摘要及其来源和更新时间

### Requirement: 作者可以修改章节摘要

拥有章节编辑权限的作者 SHALL 在章节详情的摘要区编辑情节、人物和伏笔。界面 SHALL 使用当前章节摘要预填可用内容，并按三栏分别提交。系统 SHALL 保留人工摘要的各栏内容和既有三行格式，将伏笔保存到「未收线」，并记录人工来源和更新后的摘要版本。保存 SHALL 保持章节正文原状，并触发该章摘要相关索引刷新。

#### Scenario: 作者修正一条伏笔

- **WHEN** 作者进入章节详情编辑摘要，将某件物件的使用条件改成正确表述并保存
- **THEN** 刷新后章节详情 SHALL 展示修正后的摘要并标明人工来源，章节正文 SHALL 保持原状
- **AND** 摘要索引 SHALL 使用已保存的新版本作为刷新来源

#### Scenario: 人工摘要超过 AI 字段限制后完整读回

- **WHEN** 作者手工保存超过 AI 栏位上限的摘要，情节字段中还含有「人物：」字样
- **THEN** 再次打开编辑器时，系统 SHALL 完整显示所保存的三栏内容，情节内的字样 SHALL 留在原栏
- **AND** 后续检索 SHALL 以这一份保存摘要为来源，并在生成上下文时另行应用预算

#### Scenario: 编辑期间来源版本变化

- **WHEN** 作者打开摘要编辑器后，另一入口先更新了该章摘要，或者编辑期间对应章节已被替换或移位
- **THEN** 系统 SHALL 提示保存冲突，保留当前输入和已保存摘要，由作者重新核对后保存
