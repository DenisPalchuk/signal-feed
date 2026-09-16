import type { PipelineRun, PipelineRunStatus } from "../entities/pipeline-run";
import type { DaoDependencies } from "./dao.types";

type PipelineRunRow = {
  error_code: string | null;
  feeds_attempted: number;
  feeds_failed: number;
  feeds_succeeded: number;
  finished_at: string | null;
  id: string;
  items_duplicate: number;
  items_new: number;
  items_received: number;
  started_at: string;
  status: PipelineRunStatus;
  trigger: PipelineRun["trigger"];
};

export type PipelineRunCompletion = {
  errorCode: string | null;
  feedsAttempted: number;
  feedsFailed: number;
  feedsSucceeded: number;
  finishedAt: string;
  itemsDuplicate: number;
  itemsNew: number;
  itemsReceived: number;
  status: Exclude<PipelineRunStatus, "RUNNING">;
};

function mapPipelineRun(row: PipelineRunRow): PipelineRun {
  return {
    id: row.id,
    trigger: row.trigger,
    status: row.status,
    feedsAttempted: row.feeds_attempted,
    feedsSucceeded: row.feeds_succeeded,
    feedsFailed: row.feeds_failed,
    itemsReceived: row.items_received,
    itemsNew: row.items_new,
    itemsDuplicate: row.items_duplicate,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    errorCode: row.error_code,
  };
}

export class PipelineRunsDao {
  readonly #db: D1Database;

  constructor({ db }: DaoDependencies) {
    this.#db = db;
  }

  async create(run: PipelineRun): Promise<void> {
    await this.#db
      .prepare(
        `INSERT INTO pipeline_runs (
          id, trigger, status, feeds_attempted, feeds_succeeded, feeds_failed,
          items_received, items_new, items_duplicate, started_at, finished_at, error_code
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        run.id,
        run.trigger,
        run.status,
        run.feedsAttempted,
        run.feedsSucceeded,
        run.feedsFailed,
        run.itemsReceived,
        run.itemsNew,
        run.itemsDuplicate,
        run.startedAt,
        run.finishedAt,
        run.errorCode,
      )
      .run();
  }

  async finish(id: string, completion: PipelineRunCompletion): Promise<boolean> {
    const result = await this.#db
      .prepare(
        `UPDATE pipeline_runs SET
          status = ?, feeds_attempted = ?, feeds_succeeded = ?, feeds_failed = ?,
          items_received = ?, items_new = ?, items_duplicate = ?, finished_at = ?,
          error_code = ?
         WHERE id = ? AND status = 'RUNNING'`,
      )
      .bind(
        completion.status,
        completion.feedsAttempted,
        completion.feedsSucceeded,
        completion.feedsFailed,
        completion.itemsReceived,
        completion.itemsNew,
        completion.itemsDuplicate,
        completion.finishedAt,
        completion.errorCode,
        id,
      )
      .run();
    return result.meta.changes === 1;
  }

  async listRecent(limit: number): Promise<PipelineRun[]> {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError("Pipeline run list limit must be a positive integer");
    }
    const result = await this.#db
      .prepare("SELECT * FROM pipeline_runs ORDER BY started_at DESC, id DESC LIMIT ?")
      .bind(limit)
      .all<PipelineRunRow>();
    return result.results.map(mapPipelineRun);
  }
}
