export const GLOBAL_WORKSPACE_PROJECT_ID = '__global__';

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export const PIPELINE_STAGES = ['research', 'design', 'implement', 'test', 'review', 'address'] as const;
export type PipelineStage = (typeof PIPELINE_STAGES)[number];

/** Adaptive pipelines let the stage agent pick the follow-up; 'done' and 'stop' end the run. */
export const PIPELINE_DECISIONS = [...PIPELINE_STAGES, 'done', 'stop'] as const;
export type PipelineDecision = (typeof PIPELINE_DECISIONS)[number];

export const RECOMMENDED_PIPELINE_MODEL = { provider: 'meta', model: 'muse-spark-1.3-contributor' } as const;

export const MAX_CHANGE_DESCRIPTION_CHARS = 100_000;
export const MAX_PIPELINE_METADATA_CONTEXT_CHARS = 8_000;
export const MAX_PIPELINE_PROMPT_CHARS = 120_000;
export const MAX_JOB_PROMPT_CHARS = 100_000;
