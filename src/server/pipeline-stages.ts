export type PipelineStage = 'design' | 'research' | 'implement' | 'review' | 'test' | 'address';
export const PIPELINE_STAGES: PipelineStage[] = ['research', 'design', 'implement', 'test', 'review', 'address'];
/** Adaptive pipelines let the stage agent pick the follow-up; 'done' and 'stop' end the run. */
export type PipelineDecision = PipelineStage | 'done' | 'stop';
export const PIPELINE_DECISIONS: PipelineDecision[] = [...PIPELINE_STAGES, 'done', 'stop'];

const adaptiveGuide: Record<PipelineStage, string> = {
  design: 'Typical follow-ups: research (if the codebase still needs investigation) or implement.',
  research: 'Typical follow-ups: design (if the approach needs a design) or implement.',
  implement: 'Typical follow-ups: test, then review. Choose implement again only if work is unfinished.',
  review: 'Typical follow-ups: address (changes requested), test (approved but untested) or done (approved and tests passed for this revision).',
  test: 'Choose review after passing tests, address after failures, or done only with current approved independent review and passing tests.',
  address: 'Typical follow-ups: test, then review.',
};
export function adaptiveStagePrompt(stage: PipelineStage) {
  return `This is an adaptive Orchestra pipeline. When this ${stage} stage is complete, call choose_next_stage exactly once with the follow-up stage (${PIPELINE_DECISIONS.join(', ')}) and a short reason. ${adaptiveGuide[stage]} Use done only when an approved review and passing tests exist for the current revision, or when the request needs no code changes. Use stop to hand the decision back to a human.`;
}
