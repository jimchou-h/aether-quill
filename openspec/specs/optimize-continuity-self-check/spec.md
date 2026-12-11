# optimize-continuity-self-check Specification

## Purpose

定义方案改写首稿的自动连续性自检、缺口展示与作者补修流程，使作者能够在确认前核对首稿、标记遗漏问题、查看修复结果或回退，并明确决定是否应用到章节正文。

## Requirements

### Requirement: Continuity review after from-plan draft

The system SHALL review from-plan drafts against the confirmed plan and original text. It MUST report only material gaps, such as missed beats, lost protected content, dangling references, spatial or pose conflicts, missing transitions, or broken verbatim locks. It MUST NOT request prose enrichment. The plan-based rewrite adherence specification defines the detailed review criteria.

#### Scenario: Review finds no material gaps

- **WHEN** continuity review runs on a draft that satisfies the plan continuity contract
- **THEN** the system reports no material gaps (empty issue list or equivalent CLOSED result)
- **AND** the draft shown to the author remains that draft without an automatic refine pass

#### Scenario: Review finds material gaps

- **WHEN** continuity review finds one or more continuity defects
- **THEN** the system returns a gap summary suitable for display and for driving a single author-requested refine pass
- **AND** each issue identifies the defect type and an actionable fix intent

### Requirement: Automatic self-check before author final review

For the manual from-plan optimize flow, a successful first draft SHALL trigger continuity review automatically. Only the author may trigger a follow-up refinement or apply the candidate.

#### Scenario: Author decides whether to refine when gaps exist

- **WHEN** continuity review reports material gaps after the initial from-plan draft
- **THEN** the system MUST preserve the first draft and display the gaps with an optional refinement action
- **AND** only an explicit author action may refine that reviewed draft and its gaps; a successful refinement consumes the review result and becomes the displayed candidate
- **AND** a failed or interrupted refinement preserves the candidate from before the request and can be retried by the author while the review is still current

#### Scenario: Skip refine when review is clean

- **WHEN** continuity review reports no material gaps
- **THEN** the system MUST NOT run an automatic refine pass
- **AND** the author is shown the original draft with a passed self-check summary

#### Scenario: Apply still requires confirmation

- **WHEN** self-check and optional refine finish
- **THEN** the chapter body in persistence MUST remain unchanged until the author explicitly applies the draft

### Requirement: Author can mark remaining issues for AI fix

After the self-checked final candidate is shown, the author SHALL be able to describe remaining issues and request an AI fix without being forced to re-run a full plan generation.

#### Scenario: Mark issues and repair

- **WHEN** the author submits one or more marked issue notes against the current final candidate
- **THEN** the system runs a repair pass constrained by those notes (refine and/or span fix)
- **AND** updates the displayed final candidate to the repair result
- **AND** still requires explicit apply before overwriting the stored chapter

#### Scenario: Preserve pre-repair draft for comparison

- **WHEN** an author-requested refinement or repair replaces the displayed draft
- **THEN** the client SHOULD keep the previous candidate available for the author to compare or revert within the optimize session
