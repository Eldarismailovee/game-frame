import type { Pool } from "pg";

export async function snapshot(db: Pool) {
  const {
    rows: [row],
  } = await db.query(`
    SELECT deadlocks::int, xact_commit::bigint AS commits, xact_rollback::bigint AS rollbacks,
      (SELECT wal_bytes::bigint FROM pg_stat_wal) AS wal,
      (SELECT count(*)::int FROM pg_stat_activity WHERE datname=current_database() AND state='active') AS active,
      (SELECT count(*)::int FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock') AS blocked,
      (SELECT count(*)::int FROM pg_locks WHERE NOT granted) AS waiting_locks,
      (SELECT count(*)::int FROM pg_locks WHERE granted) AS locks
    FROM pg_stat_database WHERE datname=current_database()`);
  return {
    ...row,
    totalCount: db.totalCount,
    idleCount: db.idleCount,
    waitingCount: db.waitingCount,
  };
}

export function monitor(db: Pool, waiting: (n: number) => void) {
  const peak = {
    totalCount: 0,
    idleCount: 0,
    waitingCount: 0,
    waitingLocks: 0,
    blocked: 0,
  };
  let sampling = false,
    failed = false;
  const sample = () => {
    waiting(db.waitingCount);
    for (const key of ["totalCount", "idleCount", "waitingCount"] as const)
      peak[key] = Math.max(peak[key], db[key]);
  };
  sample();
  const pool = setInterval(sample, 100);
  const locks = setInterval(async () => {
    if (sampling) return;
    sampling = true;
    try {
      const row = await snapshot(db);
      peak.waitingLocks = Math.max(peak.waitingLocks, row.waiting_locks);
      peak.blocked = Math.max(peak.blocked, row.blocked);
    } catch {
      failed = true;
    } finally {
      sampling = false;
    }
  }, 1000);
  return () => {
    sample();
    clearInterval(pool);
    clearInterval(locks);
    if (failed) throw Error("sampling");
    return peak;
  };
}
