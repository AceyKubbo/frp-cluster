use crate::error::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// File stored inside the default app-local data directory to remember a user-chosen data directory.
pub const DATA_DIR_POINTER_FILENAME: &str = "data-dir.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DataDirPointer {
    data_dir: String,
}

/// Manages the persistent pointer that tells subsequent launches where custom data lives.
#[derive(Debug, Clone)]
pub struct DataDirPointerStore {
    pub default_data_dir: PathBuf,
    pub pointer_file: PathBuf,
}

impl DataDirPointerStore {
    pub fn new(default_data_dir: impl Into<PathBuf>) -> Self {
        let default_data_dir = default_data_dir.into();
        let pointer_file = default_data_dir.join(DATA_DIR_POINTER_FILENAME);
        Self {
            default_data_dir,
            pointer_file,
        }
    }

    pub fn read_saved(&self) -> Option<PathBuf> {
        read_data_dir_pointer(&self.pointer_file)
    }

    /// Priority: explicit env override > saved custom data directory > default app-local directory.
    pub fn resolve_initial(&self, env_override: Option<&str>) -> PathBuf {
        if let Some(env) = env_override.map(str::trim).filter(|s| !s.is_empty()) {
            return PathBuf::from(env);
        }
        self.read_saved().unwrap_or_else(|| self.default_data_dir.clone())
    }

    /// Persist a successfully initialized target directory so restarts reopen it.
    /// Choosing the default directory removes any previously saved pointer.
    pub fn persist_chosen(&self, chosen_dir: &Path) -> CoreResult<()> {
        if paths_equivalent(chosen_dir, &self.default_data_dir) {
            self.clear()
        } else {
            self.write(chosen_dir)
        }
    }

    pub fn clear(&self) -> CoreResult<()> {
        if self.pointer_file.exists() {
            std::fs::remove_file(&self.pointer_file).map_err(|e| {
                CoreError::internal(format!("清除自定义数据目录记录失败：{e}"))
            })?;
        }
        Ok(())
    }

    pub fn write(&self, dir: &Path) -> CoreResult<()> {
        let dir_str = dir.to_string_lossy().trim().to_string();
        if dir_str.is_empty() {
            return Err(CoreError::bad_request("目标数据目录不能为空"));
        }
        if let Some(parent) = self.pointer_file.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|e| {
                    CoreError::internal(format!("创建数据目录配置目录失败：{e}"))
                })?;
            }
        }
        let payload = serde_json::to_vec_pretty(&DataDirPointer { data_dir: dir_str })
            .map_err(|e| CoreError::internal(format!("序列化数据目录配置失败：{e}")))?;

        let tmp_path = self.pointer_file.with_file_name(format!(
            ".{}.{}.tmp",
            DATA_DIR_POINTER_FILENAME,
            std::process::id()
        ));
        std::fs::write(&tmp_path, payload)
            .map_err(|e| CoreError::internal(format!("写入数据目录配置失败：{e}")))?;
        if self.pointer_file.exists() {
            if let Err(e) = std::fs::remove_file(&self.pointer_file) {
                let _ = std::fs::remove_file(&tmp_path);
                return Err(CoreError::internal(format!("更新数据目录配置失败：{e}")));
            }
        }
        if let Err(e) = std::fs::rename(&tmp_path, &self.pointer_file) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(CoreError::internal(format!("保存数据目录配置失败：{e}")));
        }
        Ok(())
    }
}

pub fn read_data_dir_pointer(pointer_file: &Path) -> Option<PathBuf> {
    let raw = std::fs::read_to_string(pointer_file).ok()?;
    let parsed: DataDirPointer = serde_json::from_str(&raw).ok()?;
    let trimmed = parsed.data_dir.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(PathBuf::from(trimmed))
}

pub fn paths_equivalent(a: &Path, b: &Path) -> bool {
    if let (Ok(ca), Ok(cb)) = (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        if cfg!(windows) {
            return ca.to_string_lossy().eq_ignore_ascii_case(&cb.to_string_lossy());
        }
        return ca == cb;
    }
    normalize_path_string(a) == normalize_path_string(b)
}

fn normalize_path_string(p: &Path) -> String {
    let mut s = p.to_string_lossy().replace('/', "\\");
    while s.len() > 3 && s.ends_with('\\') {
        s.pop();
    }
    if cfg!(windows) {
        s.to_ascii_lowercase()
    } else {
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pointer_roundtrip_priority_and_clear() {
        let tmp = tempfile::tempdir().unwrap();
        let default_dir = tmp.path().join("default-app-data");
        std::fs::create_dir_all(&default_dir).unwrap();
        let store = DataDirPointerStore::new(&default_dir);

        assert_eq!(store.resolve_initial(None), default_dir);
        assert_eq!(
            store.resolve_initial(Some("  E:\\env-override  ")),
            PathBuf::from("E:\\env-override")
        );

        let custom_dir = tmp.path().join("custom").join("nested");
        std::fs::create_dir_all(&custom_dir).unwrap();
        store.persist_chosen(&custom_dir).unwrap();
        assert!(store.pointer_file.is_file());
        assert_eq!(store.read_saved().as_deref(), Some(custom_dir.as_path()));
        assert_eq!(store.resolve_initial(None), custom_dir);
        // Env override still takes precedence over saved custom dir.
        assert_eq!(
            store.resolve_initial(Some("F:\\explicit")),
            PathBuf::from("F:\\explicit")
        );

        // Choosing default dir removes the pointer.
        store.persist_chosen(&default_dir).unwrap();
        assert!(!store.pointer_file.exists());
        assert_eq!(store.resolve_initial(None), default_dir);

        // Corrupt pointer file falls back to default dir instead of crashing.
        std::fs::write(&store.pointer_file, "{broken json").unwrap();
        assert_eq!(store.resolve_initial(None), default_dir);
        std::fs::write(
            &store.pointer_file,
            serde_json::json!({ "dataDir": "   " }).to_string(),
        )
        .unwrap();
        assert_eq!(store.resolve_initial(None), default_dir);
    }
}
