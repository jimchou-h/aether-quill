# persona-card-link-display Specification

## Purpose
让作者在人物列表按人物 ID 确认角色卡关联，并进入同一项目的知识库编辑器维护已有卡片或创建关联卡片。编辑完成后，返回来源人物继续操作。
## Requirements
### Requirement: Persona page shows linked persona cards
The Persona settings page MUST resolve linked `persona_card` documents using the same unwrapped document list payload as other project pages, and MUST display the linked card title when a card’s `personaId` matches the persona.

#### Scenario: Bound card shows as linked
- **WHEN** a knowledge-base `persona_card` has `personaId` set to persona P and the user opens the Persona settings page
- **THEN** persona P’s「关联角色卡」control MUST show that card’s title (not「未关联」)

#### Scenario: Unbound persona stays unlinked
- **WHEN** no `persona_card` has `personaId` equal to persona P
- **THEN** persona P’s「关联角色卡」control MUST show「未关联」

#### Scenario: Document list unwrap is array-safe
- **WHEN** the documents list API response has already been unwrapped to an array by the HTTP client
- **THEN** the Persona page MUST treat that array as the document list (MUST NOT read a nested `.data` that yields an empty list)

### Requirement: 从人物维护已关联或新建的静态角色卡

人物列表 SHALL 为已保存的人物提供通往该项目知识库角色卡编辑器的操作，沿用按人物 ID 判定的现有关联结果。通过该入口保存成功或取消后 SHALL 返回原项目的人物列表并定位来源人物。

#### Scenario: 打开已有角色卡

- **WHEN** 当前人物已有角色卡，作者点击打开
- **THEN** 系统 SHALL 打开该人物当前显示的文档，保留原文及关联；同名人物的卡、其他旧卡均不受影响

#### Scenario: 预填并决定是否保存

- **WHEN** 已确认该人物没有关联卡，作者点击建卡
- **THEN** 编辑器 SHALL 预填角色卡类型和该人物 ID，只有作者显式保存才创建文档。保存成功返回来源人物并可打开新卡，取消则返回来源人物且项目不新增卡片

#### Scenario: 关联查询失败后重试找到已有卡

- **WHEN** 人物已加载成功，但该项目的角色卡查询失败
- **THEN** 人物列表 SHALL 继续可见并提供重试，关联未知期间不会提供建卡或提交创建请求
- **AND** 重试成功并发现已有卡后，打开操作 SHALL 使用该项目、该人物对应的文档 ID，即使另一个人物同名

#### Scenario: 编辑器保存失败

- **WHEN** 对关联角色卡的保存请求失败
- **THEN** 系统 SHALL 保留编辑器输入和已有的章节人物状态及关联关系，并允许重试
