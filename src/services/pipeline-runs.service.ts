import type { PipelineRunsDao } from "../dao/pipeline-runs.dao";
import type { PipelineRun } from "../entities/pipeline-run";

type PipelineRunsServiceDependencies = {
  pipelineRunsDao: Pick<PipelineRunsDao, "listRecent">;
};

export class PipelineRunsService {
  readonly #pipelineRunsDao: PipelineRunsServiceDependencies["pipelineRunsDao"];

  constructor({ pipelineRunsDao }: PipelineRunsServiceDependencies) {
    this.#pipelineRunsDao = pipelineRunsDao;
  }

  async listRecent(limit: number): Promise<PipelineRun[]> {
    return this.#pipelineRunsDao.listRecent(limit);
  }
}
