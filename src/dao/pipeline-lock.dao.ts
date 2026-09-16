import type { DaoDependencies } from "./dao.types";

export class PipelineLockDao {
  readonly #db: D1Database;

  constructor({ db }: DaoDependencies) {
    this.#db = db;
  }

  async acquire(name: string, ownerId: string, now: string, leaseUntil: string): Promise<boolean> {
    const result = await this.#db
      .prepare(
        `INSERT INTO pipeline_locks (name, owner_id, lease_until)
         VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           owner_id = excluded.owner_id,
           lease_until = excluded.lease_until
         WHERE pipeline_locks.lease_until <= ?
            OR pipeline_locks.owner_id = excluded.owner_id`,
      )
      .bind(name, ownerId, leaseUntil, now)
      .run();
    return result.meta.changes === 1;
  }

  async release(name: string, ownerId: string): Promise<boolean> {
    const result = await this.#db
      .prepare("DELETE FROM pipeline_locks WHERE name = ? AND owner_id = ?")
      .bind(name, ownerId)
      .run();
    return result.meta.changes === 1;
  }
}
