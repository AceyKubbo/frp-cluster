use crate::state::DesktopCoreState;
use base64::Engine as _;
use frp_core::api::{ApiRequest, ApiResponse};
use frp_core::app_core::{BootstrapStatus, InspectLegacyResult, MigrationResult};
use frp_core::CoreError;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

#[tauri::command(rename_all = "camelCase")]
pub async fn core_request(
    state: tauri::State<'_, DesktopCoreState>,
    request: ApiRequest,
) -> Result<ApiResponse, String> {
    let core = state.core().await?;
    Ok(core.request(request).await)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn bootstrap_status(
    state: tauri::State<'_, DesktopCoreState>,
) -> Result<BootstrapStatus, String> {
    let core = state.core().await?;
    Ok(core.bootstrap_status().await)
}

#[tauri::command(rename_all = "camelCase")]
pub async fn inspect_legacy_source(
    state: tauri::State<'_, DesktopCoreState>,
    data_dir: String,
) -> Result<InspectLegacyResult, CoreError> {
    let core = state.core().await.map_err(CoreError::internal)?;
    core.inspect_legacy_source(&data_dir).await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn run_legacy_migration(
    state: tauri::State<'_, DesktopCoreState>,
    source_data_dir: String,
    panel_secret: Option<String>,
    target_data_dir: Option<String>,
) -> Result<MigrationResult, CoreError> {
    let core = state.core().await.map_err(CoreError::internal)?;
    core.run_legacy_migration(&source_data_dir, panel_secret, target_data_dir)
        .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn initialize_fresh_database(
    state: tauri::State<'_, DesktopCoreState>,
    target_data_dir: Option<String>,
) -> Result<MigrationResult, CoreError> {
    let core = state.core().await.map_err(CoreError::internal)?;
    core.initialize_fresh_database(target_data_dir).await
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveExportInput {
    pub filename: String,
    pub content_base64: String,
    #[serde(default)]
    pub mime: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveExportResult {
    pub saved: bool,
    pub path: Option<String>,
}

pub fn sanitize_export_filename(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw);
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim();
    let no_trailing_dots = trimmed.trim_end_matches(['.', ' ']);
    let limited: String = no_trailing_dots.chars().take(150).collect();
    if limited.is_empty() {
        "export.txt".to_string()
    } else {
        limited
    }
}

pub fn write_export_to_path(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    let file_name = path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "export".to_string());
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_name = format!(".{file_name}.{}.{stamp}.tmp", std::process::id());
    let tmp_path: PathBuf = path
        .parent()
        .unwrap_or_else(|| Path::new(""))
        .join(tmp_name);

    {
        use std::io::Write;
        let mut f = std::fs::File::create(&tmp_path)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }

    if path.exists() {
        if let Err(e) = std::fs::remove_file(path) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(e);
        }
    }
    if let Err(e) = std::fs::rename(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(e);
    }
    Ok(())
}

fn decode_base64_any(s: &str) -> Result<Vec<u8>, String> {
    let compact: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .or_else(|_| {
            base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(compact.as_bytes())
        })
        .map_err(|e| format!("导出内容编码无效：{e}"))
}

#[tauri::command(rename_all = "camelCase")]
pub async fn save_export_file(
    app: AppHandle,
    input: SaveExportInput,
) -> Result<SaveExportResult, String> {
    let _mime = input.mime.unwrap_or_default();
    let bytes = decode_base64_any(&input.content_base64)?;
    let filename = sanitize_export_filename(&input.filename);

    let picked: Option<PathBuf> = tokio::task::spawn_blocking(move || {
        let fp = app
            .dialog()
            .file()
            .set_file_name(&filename)
            .blocking_save_file()?;
        fp.into_path().ok()
    })
    .await
    .map_err(|e| format!("保存对话框异常：{e}"))?;

    let Some(dest) = picked else {
        return Ok(SaveExportResult {
            saved: false,
            path: None,
        });
    };

    let dest_for_write = dest.clone();
    tokio::task::spawn_blocking(move || write_export_to_path(&dest_for_write, &bytes))
        .await
        .map_err(|e| format!("写入导出文件任务异常：{e}"))?
        .map_err(|e| format!("写入导出文件失败：{e}"))?;

    Ok(SaveExportResult {
        saved: true,
        path: Some(dest.to_string_lossy().into_owned()),
    })
}

#[tauri::command(rename_all = "camelCase")]
pub async fn pick_data_directory(app: AppHandle) -> Option<String> {
    let picked = tokio::task::spawn_blocking(move || {
        app.dialog().file().blocking_pick_folder().and_then(|fp| {
            fp.into_path()
                .ok()
                .map(|p| p.to_string_lossy().into_owned())
        })
    })
    .await
    .unwrap_or(None);
    picked
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_filenames_against_traversal_and_invalid_chars() {
        assert_eq!(sanitize_export_filename("../../evil.json"), "evil.json");
        assert_eq!(sanitize_export_filename("a\\b\\report.yaml"), "report.yaml");
        assert_eq!(sanitize_export_filename("a:b*c?.csv"), "a_b_c_.csv");
        assert_eq!(sanitize_export_filename(""), "export.txt");
        assert_eq!(sanitize_export_filename("   . "), "export.txt");
    }

    #[test]
    fn writes_and_overwrites_files() {
        let dir = std::env::temp_dir().join(format!(
            "frp-export-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let target = dir.join("out.json");
        write_export_to_path(&target, b"first").unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"first");
        write_export_to_path(&target, b"second-longer").unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"second-longer");
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .collect();
        assert_eq!(leftovers.len(), 1, "temp files should be cleaned up");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn base64_decoder_accepts_standard_and_urlsafe() {
        assert_eq!(decode_base64_any("aGVsbG8=").unwrap(), b"hello");
        assert_eq!(decode_base64_any("aGVsbG8").unwrap(), b"hello");
    }
}
