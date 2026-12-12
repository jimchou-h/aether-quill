# persona-chapter-status-view Specification

## Purpose

在人物设定页展示最近状态，并支持按章节查看历史快照。统一解析保存过的着装、外貌和状态，对旧格式与截断内容提供一致的可读反馈。

## Requirements

### Requirement: View persona status as of a chapter

The Persona settings UI MUST allow the user to view a persona’s status using `chapterStates` (chapter-anchored snapshots), not only the latest `persona.state` mirror. 最新状态与按章历史快照 MUST 经过同一个状态文本解析：兼容带文字前缀、带 Markdown 围栏和无法完整解析的截断文本。解析成功时界面 MUST 显示结构化的状态字段；无法解析时界面 MUST 显示说明状态内容不完整并建议重新生成的可读提示，MUST NOT 原样展示 JSON 片段。服务端保存人物状态时 MUST NOT 截短状态文本。

#### Scenario: Default shows latest state

- **WHEN** the user opens a persona without selecting a historical chapter filter
- **THEN** the UI MUST show the current `persona.state` (latest mirror), consistent with today’s default

#### Scenario: Filter by chapter uses chapterStates

- **WHEN** the user selects「截至第 N 章」(or equivalent) for a persona that has `chapterStates` entries
- **THEN** the UI MUST display the snapshot resolved for chapter N (same semantics as generation-side `resolvePersonaSnapshotAsOfChapter`: the latest `chapterStates` entry with `chapterNo <= N`, else fall back to `persona.state` if none)

#### Scenario: Empty chapterStates falls back

- **WHEN** the user selects a chapter filter but the persona has no `chapterStates`
- **THEN** the UI MUST fall back to `persona.state` and MUST NOT crash

#### Scenario: 带前缀或围栏的状态文本

- **WHEN** 状态文本形如 `状态：{"clothing":"斗篷"}` 或被 Markdown 围栏包裹
- **THEN** 最新视图与历史快照视图 MUST 都解析出结构化字段并正常显示

#### Scenario: 截断的状态文本

- **WHEN** 状态文本是不完整的 JSON，例如以 `状态：{"clothing":...` 结尾而无法解析
- **THEN** 界面 MUST 显示说明状态内容不完整并建议重新生成的提示，MUST NOT 显示原始片段
- **AND** 最新视图与按章历史视图 MUST 表现一致

#### Scenario: 服务端保存不截短

- **WHEN** 模型返回一份超过显示长度的完整状态文本
- **THEN** 服务端 MUST 完整保存该文本，由显示层负责解析与降级

### Requirement: Chapter status is read-only in this change
This change MUST NOT require a new API to edit historical `chapterStates` rows; editing continues to update the latest persona state unless a follow-up change expands write semantics.

#### Scenario: No new write contract required
- **WHEN** the user only views status as of chapter N
- **THEN** the client MUST use existing persona payload fields (`state`, `chapterStates`) without requiring new OpenAPI endpoints

### Requirement: 在章节摘要旁核对本章人物状态

系统 SHALL 在当前章摘要旁提供独立的章末人物状态区域，按人物展示已知的衣着、外貌、状态、位置和持物，支持更新本章状态，并保留摘要的既有读写路径。

#### Scenario: 区分当章与历史状态

- **WHEN** 本章人物有当前正文快照、仅有旧章记录、快照已过期或尚未提取
- **THEN** 界面 SHALL 分别标明本章记录、来源章、过期或待提取。旧章记录不得显示为本章新事实；切章后不得混入前一个页面所选章的数据。

#### Scenario: 编辑摘要期间更新状态

- **WHEN** 作者正在编辑摘要并从同一区域发起更新人物状态
- **THEN** 系统 SHALL 仅更新目标章的人物状态，保留摘要输入；遇到部分成功或失败时反馈结果并允许重试，不用最新人物状态覆盖历史章。
