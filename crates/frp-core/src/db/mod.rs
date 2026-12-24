pub mod rows;
pub mod schema;

pub use rows::*;
pub use schema::{ensure_default_cluster, init_schema, reconcile_interrupted_batches};

use crate::error::{CoreError, CoreResult};
use crate::jsutil::json_stringify_compact;
use base64::Engine;
use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};

#[macro_export]
macro_rules! dbparams {
    () => {
        Vec::<serde_json::Value>::new()
    };
    ($($x:expr),+ $(,)?) => {
        vec![$(serde_json::to_value(&$x).unwrap_or(serde_json::Value::Null)),+]
    };
}

pub fn sql_value(v: &Value) -> SqlValue {
    match v {
        Value::Null => SqlValue::Null,
        Value::Bool(b) => SqlValue::Integer(if *b { 1 } else { 0 }),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                SqlValue::Integer(i)
            } else if let Some(u) = n.as_u64() {
                if u <= i64::MAX as u64 {
                    SqlValue::Integer(u as i64)
                } else {
                    SqlValue::Real(u as f64)
                }
            } else {
                SqlValue::Real(n.as_f64().unwrap_or(0.0))
            }
        }
        Value::String(s) => SqlValue::Text(s.clone()),
        Value::Array(_) | Value::Object(_) => SqlValue::Text(json_stringify_compact(v)),
    }
}

fn value_ref_to_json(v: ValueRef<'_>) -> Value {
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => Value::Number(i.into()),
        ValueRef::Real(f) => serde_json::Number::from_f64(f)
            .map(Value::Number)
            .unwrap_or(Value::Null),
        ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Blob(b) => Value::String(base64::engine::general_purpose::STANDARD.encode(b)),
    }
}

pub fn row_to_map(row: &rusqlite::Row<'_>) -> rusqlite::Result<Map<String, Value>> {
    let stmt = row.as_ref();
    let names: Vec<String> = stmt.column_names().map(|s| s.to_string()).collect();
    let mut map = Map::with_capacity(names.len());
    for (i, name) in names.iter().enumerate() {
        map.insert(name.clone(), value_ref_to_json(row.get_ref(i)?));
    }
    Ok(map)
}

pub fn run_sql(conn: &Connection, sql: &str, params: &[Value]) -> CoreResult<SqlRunResult> {
    let sql_params: Vec<SqlValue> = params.iter().map(sql_value).collect();
    let mut stmt = conn.prepare(sql)?;
    let changes = stmt.execute(rusqlite::params_from_iter(sql_params.iter()))?;
    Ok(SqlRunResult {
        changes: changes as u64,
        last_insert_rowid: conn.last_insert_rowid(),
    })
}

pub fn get_one(conn: &Connection, sql: &str, params: &[Value]) -> CoreResult<Option<Map<String, Value>>> {
    let sql_params: Vec<SqlValue> = params.iter().map(sql_value).collect();
    let mut stmt = conn.prepare(sql)?;
    let mut rows = stmt.query(rusqlite::params_from_iter(sql_params.iter()))?;
    match rows.next()? {
        Some(row) => Ok(Some(row_to_map(row)?)),
        None => Ok(None),
    }
}

pub fn all_sql(conn: &Connection, sql: &str, params: &[Value]) -> CoreResult<Vec<Map<String, Value>>> {
    let sql_params: Vec<SqlValue> = params.iter().map(sql_value).collect();
    let mut stmt = conn.prepare(sql)?;
    let mut rows = stmt.query(rusqlite::params_from_iter(sql_params.iter()))?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        out.push(row_to_map(row)?);
    }
    Ok(out)
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlRunResult {
    pub changes: u64,
    pub last_insert_rowid: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct NodeConnInput {
    pub id: String,
    pub kind: String,
    #[serde(default)]
    pub name: String,
    pub endpoint: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub tls_skip_verify: bool,
    #[serde(default = "default_timeout")]
    pub timeout_ms: i64,
    #[serde(default)]
    pub is_demo: bool,
    #[serde(default)]
    pub client_id: String,
    #[serde(default)]
    pub server_addr: String,
    #[serde(default)]
    pub server_port: Option<i64>,
    #[serde(default)]
    pub ssh_enabled: bool,
    #[serde(default)]
    pub ssh_host: String,
    #[serde(default = "default_ssh_port")]
    pub ssh_port: i64,
    #[serde(default)]
    pub ssh_user: String,
    #[serde(default, rename = "sshPassword")]
    pub ssh_password: String,
    #[serde(default, rename = "sshPrivateKey")]
    pub ssh_private_key: String,
    #[serde(default = "default_auth_type")]
    pub ssh_auth_type: String,
    #[serde(default)]
    pub config_path: String,
    #[serde(default)]
    pub service_name: String,
    #[serde(default)]
    pub use_sudo: bool,
}

fn default_timeout() -> i64 {
    6000
}
fn default_ssh_port() -> i64 {
    22
}
fn default_auth_type() -> String {
    "password".to_string()
}

type Job = Box<dyn FnOnce(&mut Connection) + Send + 'static>;

struct DbInner {
    tx: Mutex<Option<UnboundedSender<Job>>>,
    join: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl Drop for DbInner {
    fn drop(&mut self) {
        if let Ok(mut g) = self.tx.lock() {
            g.take();
        }
        if let Ok(mut j) = self.join.lock() {
            if let Some(h) = j.take() {
                let _ = h.join();
            }
        }
    }
}

#[derive(Clone)]
pub struct DbHandle {
    inner: Arc<DbInner>,
    pub path: PathBuf,
}

impl DbHandle {
    /// Open database on a dedicated worker thread. Schema + default pool are ensured before returning.
    pub fn open(path: impl Into<PathBuf>) -> CoreResult<Self> {
        Self::open_with(path.into(), true, true)
    }

    pub fn open_raw(path: impl Into<PathBuf>) -> CoreResult<Self> {
        Self::open_with(path.into(), false, false)
    }

    fn open_with(path: PathBuf, init: bool, reconcile: bool) -> CoreResult<Self> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        let path_clone = path.clone();
        let (job_tx, mut job_rx) = unbounded_channel::<Job>();
        let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel::<CoreResult<()>>(1);

        let join = std::thread::Builder::new()
            .name("frp-sqlite-worker".to_string())
            .spawn(move || {
                let opened = Connection::open_with_flags(
                    &path_clone,
                    OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
                );
                let mut conn = match opened {
                    Ok(c) => c,
                    Err(e) => {
                        let _ = ready_tx.send(Err(CoreError::internal(format!("打开数据库失败：{e}"))));
                        return;
                    }
                };
                if init {
                    if let Err(e) = schema::configure_pragmas(&conn).and_then(|_| init_schema(&conn)) {
                        let _ = ready_tx.send(Err(e));
                        return;
                    }
                    if reconcile {
                        let _ = reconcile_interrupted_batches(&conn);
                    }
                } else {
                    // foreign_keys & busy_timeout still desirable for raw connections
                    let _ = conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
                }
                let _ = ready_tx.send(Ok(()));
                while let Some(job) = job_rx.blocking_recv() {
                    job(&mut conn);
                }
            })
            .map_err(|e| CoreError::internal(format!("启动数据库线程失败：{e}")))?;

        match ready_rx.recv() {
            Ok(Ok(())) => Ok(Self {
                inner: Arc::new(DbInner {
                    tx: Mutex::new(Some(job_tx)),
                    join: Mutex::new(Some(join)),
                }),
                path,
            }),
            Ok(Err(e)) => {
                drop(job_tx);
                let _ = join.join();
                Err(e)
            }
            Err(_) => Err(CoreError::internal("数据库工作线程提前退出")),
        }
    }

    /// Run a closure on the single SQLite worker thread. Atomic relative to all other closures.
    /// Use `conn.transaction()` inside the closure for explicit transaction boundaries.
    pub async fn run<F, T>(&self, f: F) -> CoreResult<T>
    where
        F: FnOnce(&mut Connection) -> CoreResult<T> + Send + 'static,
        T: Send + 'static,
    {
        let tx = {
            let guard = self
                .inner
                .tx
                .lock()
                .map_err(|_| CoreError::internal("数据库队列锁已损坏"))?;
            guard
                .clone()
                .ok_or_else(|| CoreError::new(503, "数据库连接已关闭"))?
        };
        let (resp_tx, resp_rx) = tokio::sync::oneshot::channel::<CoreResult<T>>();
        let job: Job = Box::new(move |conn| {
            let res = f(conn);
            let _ = resp_tx.send(res);
        });
        tx.send(job)
            .map_err(|_| CoreError::new(503, "数据库连接已关闭"))?;
        resp_rx
            .await
            .map_err(|_| CoreError::internal("数据库工作线程未返回结果"))?
    }

    /// Execute a closure inside a SQLite transaction; commits on Ok, rolls back on Err or drop.
    pub async fn tx<F, T>(&self, f: F) -> CoreResult<T>
    where
        F: FnOnce(&rusqlite::Transaction<'_>) -> CoreResult<T> + Send + 'static,
        T: Send + 'static,
    {
        self.run(move |conn| {
            let tx = conn.transaction()?;
            let out = f(&tx)?;
            tx.commit()?;
            Ok(out)
        })
        .await
    }

    pub fn path(&self) -> &PathBuf {
        &self.path
    }
}
