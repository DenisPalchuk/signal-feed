export const PIPELINE_RUN_STATUSES = [
  "RUNNING",
  "SUCCEEDED",
  "PARTIAL",
  "FAILED",
  "SKIPPED",
] as const;

export const PIPELINE_TRIGGERS = ["CRON", "MANUAL"] as const;

export type PipelineRunStatus = (typeof PIPELINE_RUN_STATUSES)[number];
export type PipelineTrigger = (typeof PIPELINE_TRIGGERS)[number];

export type PipelineRun = {
  id: string;
  trigger: PipelineTrigger;
  status: PipelineRunStatus;
  feedsAttempted: number;
  feedsSucceeded: number;
  feedsFailed: number;
  itemsReceived: number;
  itemsNew: number;
  itemsDuplicate: number;
  startedAt: string;
  finishedAt: string | null;
  errorCode: string | null;
};
