use crate::error::CoreResult;
use crate::model::{DEFAULT_CLUSTER_ID, DEFAULT_CLUSTER_NAME};
use crate::jsutil::now_iso;
use rusqlite::Connection;

pub const SCHEMA_SQL: &str = r#"
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_login_at TEXT
    );

    CREATE TABLE IF NOT EXISTS clusters (
      id TEXT PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      code TEXT DEFAULT '',
      environment TEXT DEFAULT 'production',
      region TEXT DEFAULT '',
      description TEXT DEFAULT '',
      color TEXT DEFAULT '#35d6c1',
      tags_json TEXT DEFAULT '[]',
      is_demo INTEGER DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS nodes (
      id TEXT PRIMARY KEY,
      cluster_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      username TEXT DEFAULT '',
      password_enc TEXT DEFAULT '',
      tls_skip_verify INTEGER DEFAULT 0,
      timeout_ms INTEGER DEFAULT 6000,
      server_addr TEXT DEFAULT '',
      server_port INTEGER,
      client_id TEXT DEFAULT '',
      upstream_node_id TEXT,
      tags_json TEXT DEFAULT '[]',
      is_demo INTEGER DEFAULT 0,
      ssh_enabled INTEGER DEFAULT 0,
      ssh_host TEXT DEFAULT '',
      ssh_port INTEGER DEFAULT 22,
      ssh_user TEXT DEFAULT '',
      ssh_auth_type TEXT DEFAULT 'password',
      ssh_password_enc TEXT DEFAULT '',
      ssh_key_enc TEXT DEFAULT '',
      config_path TEXT DEFAULT '',
      service_name TEXT DEFAULT '',
      use_sudo INTEGER DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(endpoint, kind),
      FOREIGN KEY(cluster_id) REFERENCES clusters(id)
    );

    CREATE TABLE IF NOT EXISTS node_states (
      node_id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'unknown',
      latency_ms INTEGER,
      version TEXT DEFAULT '',
      last_seen_at TEXT,
      checked_at TEXT,
      error TEXT DEFAULT '',
      capabilities_json TEXT DEFAULT '{}',
      summary_json TEXT DEFAULT '{}',
      server_info_json TEXT,
      proxies_json TEXT DEFAULT '[]',
      visitors_json TEXT DEFAULT '[]',
      clients_json TEXT DEFAULT '[]',
      store_proxies_json TEXT DEFAULT '[]',
      FOREIGN KEY(node_id) REFERENCES nodes(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS metric_samples (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      node_id TEXT NOT NULL,
      ts TEXT NOT NULL,
      traffic_in INTEGER DEFAULT 0,
      traffic_out INTEGER DEFAULT 0,
      rate_in REAL DEFAULT 0,
      rate_out REAL DEFAULT 0,
      cur_conns INTEGER DEFAULT 0,
      client_count INTEGER DEFAULT 0,
      proxy_online INTEGER DEFAULT 0,
      proxy_total INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_metric_samples_node_ts ON metric_samples(node_id, ts);
    CREATE INDEX IF NOT EXISTS idx_metric_samples_ts ON metric_samples(ts);

    CREATE TABLE IF NOT EXISTS batch_jobs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      action TEXT NOT NULL,
      status TEXT NOT NULL,
      target_ids_json TEXT NOT NULL DEFAULT '[]',
      params_json TEXT NOT NULL DEFAULT '{}',
      options_json TEXT NOT NULL DEFAULT '{}',
      total INTEGER DEFAULT 0,
      completed INTEGER DEFAULT 0,
      succeeded INTEGER DEFAULT 0,
      failed INTEGER DEFAULT 0,
      skipped INTEGER DEFAULT 0,
      running INTEGER DEFAULT 0,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT,
      parent_job_id TEXT
    );

    CREATE TABLE IF NOT EXISTS batch_job_items (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      node_name TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      attempt INTEGER DEFAULT 1,
      duration_ms INTEGER,
      message TEXT DEFAULT '',
      output TEXT DEFAULT '',
      resolved_params_json TEXT DEFAULT '{}',
      backup_id TEXT,
      started_at TEXT,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_batch_items_job ON batch_job_items(job_id);

    CREATE TABLE IF NOT EXISTS config_backups (
      id TEXT PRIMARY KEY,
      node_id TEXT NOT NULL,
      node_name TEXT NOT NULL,
      content TEXT NOT NULL,
      note TEXT DEFAULT '',
      size INTEGER DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_config_backups_node ON config_backups(node_id);

    CREATE TABLE IF NOT EXISTS alerts (
      id TEXT PRIMARY KEY,
      node_id TEXT,
      node_name TEXT,
      dedupe_key TEXT,
      severity TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      resolved_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_alerts_dedupe ON alerts(dedupe_key);

    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      username TEXT NOT NULL,
      action TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT,
      target_name TEXT,
      status TEXT NOT NULL,
      detail TEXT DEFAULT '',
      ip TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );
"#;

pub fn configure_pragmas(conn: &Connection) -> CoreResult<()> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;\n         PRAGMA foreign_keys = ON;\n         PRAGMA busy_timeout = 5000;",
    )?;
    Ok(())
}

pub fn ensure_default_cluster(conn: &Connection) -> CoreResult<String> {
    let found: Option<String> = conn
        .query_row(
            "SELECT id FROM clusters WHERE id = ?1 OR name = ?2 ORDER BY CASE WHEN id = ?1 THEN 0 ELSE 1 END LIMIT 1",
            rusqlite::params![DEFAULT_CLUSTER_ID, DEFAULT_CLUSTER_NAME],
            |r| r.get(0),
        )
        .ok();
    if let Some(id) = found {
        return Ok(id);
    }
    conn.execute(
        "INSERT OR IGNORE INTO clusters (id, name, code, environment, region, description, color, tags_json, is_demo, created_at)
         VALUES (?1, ?2, '', '', '', ?3, '#35d6c1', '[]', 0, ?4)",
        rusqlite::params![
            DEFAULT_CLUSTER_ID,
            DEFAULT_CLUSTER_NAME,
            "未指定分组的节点统一归入默认资源池",
            now_iso()
        ],
    )?;
    let id: String = conn.query_row(
        "SELECT id FROM clusters WHERE id = ?1 OR name = ?2 ORDER BY CASE WHEN id = ?1 THEN 0 ELSE 1 END LIMIT 1",
        rusqlite::params![DEFAULT_CLUSTER_ID, DEFAULT_CLUSTER_NAME],
        |r| r.get(0),
    )?;
    Ok(id)
}

pub fn init_schema(conn: &Connection) -> CoreResult<()> {
    conn.execute_batch(SCHEMA_SQL)?;
    let has_visitors: bool = {
        let mut stmt = conn.prepare("PRAGMA table_info(node_states)")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(1))?;
        let mut found = false;
        for r in rows {
            if r? == "visitors_json" {
                found = true;
                break;
            }
        }
        found
    };
    if !has_visitors {
        conn.execute_batch("ALTER TABLE node_states ADD COLUMN visitors_json TEXT DEFAULT '[]'")?;
    }
    ensure_default_cluster(conn)?;
    Ok(())
}

/// Desktop lifecycle reconciliation for jobs left active by a killed previous process.
pub fn reconcile_interrupted_batches(conn: &Connection) -> CoreResult<usize> {
    let now = now_iso();
    let count = conn.execute(
        "UPDATE batch_job_items SET status = 'cancelled', message = CASE WHEN message = '' THEN '应用退出导致任务中断' ELSE message END, finished_at = ?1
         WHERE status IN ('running', 'pending') AND job_id IN (SELECT id FROM batch_jobs WHERE status IN ('running', 'queued'))",
        rusqlite::params![now],
    )?;
    let jobs = {
        let mut stmt = conn.prepare("SELECT id FROM batch_jobs WHERE status IN ('running', 'queued')")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    for job_id in &jobs {
        let (total, succeeded, failed, skipped, running, completed): (i64, i64, i64, i64, i64, i64) = conn.query_row(
            "SELECT COUNT(*),
              COALESCE(SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END), 0),
              COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0),
              COALESCE(SUM(CASE WHEN status IN ('skipped','cancelled') THEN 1 ELSE 0 END), 0),
              COALESCE(SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END), 0),
              COALESCE(SUM(CASE WHEN status IN ('success','failed','skipped','cancelled') THEN 1 ELSE 0 END), 0)
             FROM batch_job_items WHERE job_id = ?1",
            rusqlite::params![job_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )?;
        let status = if failed > 0 && succeeded > 0 {
            "partial"
        } else if failed > 0 && succeeded == 0 && completed >= total {
            "failed"
        } else {
            "cancelled"
        };
        conn.execute(
            "UPDATE batch_jobs SET status = ?8,
              completed = ?2, succeeded = ?3, failed = ?4, skipped = ?5, running = ?6, finished_at = COALESCE(finished_at, ?7)
             WHERE id = ?1",
            rusqlite::params![job_id, completed, succeeded, failed, skipped, running, now, status],
        )?;
    }
    Ok(count)
}
