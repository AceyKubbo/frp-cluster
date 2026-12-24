pub mod runner;

use crate::error::{CoreError, CoreResult};
use crate::frp::definitions::{
    build_proxy_definition, build_visitor_definition, validate_proxy_definition_opts,
    validate_visitor_definition, PROXY_TYPES, VISITOR_TYPES,
};
use crate::frp::toml::{parse_toml, toml_to_json, validate_toml};
use crate::jsutil::{
    clamp_int, js_string, js_to_number, js_truthy, str_or_empty, str_nullish_empty,
};
use crate::model::{BatchActionMeta, BatchOptions, NodeDto};
use crate::upgrade::resolve_upgrade_params;
use rand::RngCore;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

static META_JSON: LazyLock<Value> = LazyLock::new(|| {
    json!([
      {
        "action": "node.check", "label": "连通巡检", "group": "巡检与同步",
        "description": "立即请求每台目标的原生管理 API 或演示端点，验证 Basic Auth 并采集最新状态、延迟与隧道指标。",
        "kinds": ["frps", "frpc"], "risk": "low", "defaultParams": {}
      },
      {
        "action": "node.sync", "label": "状态与拓扑同步", "group": "巡检与同步",
        "description": "批量重新采集节点代理、客户端列表与 Store 状态，并刷新缓存和网络拓扑图。",
        "kinds": ["frps", "frpc"], "risk": "low", "defaultParams": {}
      },
      {
        "action": "frpc.reload", "label": "热加载 frpc 配置", "group": "frpc 运维",
        "description": "调用 frpc Admin API GET /api/reload，在不重启进程的前提下重载配置文件中的代理。",
        "kinds": ["frpc"], "risk": "medium", "defaultParams": { "strictConfig": false }
      },
      {
        "action": "frpc.stop", "label": "优雅停止 frpc", "group": "frpc 运维",
        "description": "调用 POST /api/stop 优雅关闭目标 frpc 进程（主动断开管理连接属于正常现象）。执行后节点会离线，请谨慎操作。",
        "kinds": ["frpc"], "risk": "high", "defaultParams": {}
      },
      {
        "action": "proxy.create", "label": "批量下发 Store 代理", "group": "代理编排",
        "description": "通过 Store API 批量创建动态代理，无需重启 frpc。支持名称占位符与端口按目标顺序递增，或编写 JSON 模板。",
        "kinds": ["frpc"], "risk": "medium",
        "defaultParams": {
          "mode": "form", "nameTemplate": "{{nodeName}}-svc-{{index}}", "type": "tcp",
          "localIP": "127.0.0.1", "localPort": 22, "remotePort": 20000, "portStep": 1,
          "customDomains": "", "subdomain": ""
        }
      },
      {
        "action": "proxy.update", "label": "批量更新 Store 代理", "group": "代理编排",
        "description": "按精确名称列表或名称前缀匹配目标 frpc 的 Store 代理，保留原有配置并合并修改远端/本地端口、IP 或域名。",
        "kinds": ["frpc"], "risk": "medium",
        "defaultParams": { "names": "", "namePrefix": "", "remotePort": "", "portStep": 1, "localIP": "", "localPort": "", "customDomains": "" }
      },
      {
        "action": "proxy.delete", "label": "批量删除 Store 代理", "group": "代理编排",
        "description": "按名称或前缀删除目标 frpc Store 中的动态代理。仅影响 Store 条目，不删除配置文件里的静态代理。",
        "kinds": ["frpc"], "risk": "high",
        "defaultParams": { "names": "", "namePrefix": "" }
      },
      {
        "action": "visitor.create", "label": "批量下发 Store Visitor", "group": "Visitor 编排",
        "description": "通过 Store Visitor API（/api/store/visitors）批量创建 stcp / sudp / xtcp 访问端 Visitor，即时生效免重启。支持 serverName / bindPort / secretKey 模板与端口步长。",
        "kinds": ["frpc"], "risk": "medium",
        "defaultParams": {
          "mode": "form", "nameTemplate": "{{nodeName}}-visit-{{index}}", "type": "stcp",
          "serverName": "", "serverUser": "", "secretKey": "", "bindAddr": "127.0.0.1",
          "bindPort": 13389, "portStep": 0, "protocol": "quic", "keepTunnelOpen": false
        }
      },
      {
        "action": "visitor.update", "label": "批量更新 Store Visitor", "group": "Visitor 编排",
        "description": "按名称或前缀匹配目标 frpc Store 中的 Visitor，保留原配置并修改 secretKey、serverName、bindAddr、bindPort 等字段。",
        "kinds": ["frpc"], "risk": "medium",
        "defaultParams": { "names": "", "namePrefix": "", "secretKey": "", "bindAddr": "", "bindPort": "", "portStep": 0, "serverName": "", "serverUser": "", "protocol": "" }
      },
      {
        "action": "visitor.delete", "label": "批量删除 Store Visitor", "group": "Visitor 编排",
        "description": "按名称或前缀删除目标 frpc Store 中的动态 Visitor，不影响配置文件里的静态 [[visitors]]。",
        "kinds": ["frpc"], "risk": "high",
        "defaultParams": { "names": "", "namePrefix": "" }
      },
      {
        "action": "config.merge", "label": "合并下发 TOML 片段", "group": "配置下发",
        "description": "读取目标当前 TOML 深合并片段。proxies / visitors 默认按 name 逐项合并更新（可用 mergeListByName=false 整体覆盖数组，或 __delete=true 按名删除），写前自动备份并热加载/重启。",
        "kinds": ["frps", "frpc"], "risk": "high",
        "defaultParams": { "patchToml": "[transport]\npoolCount = 5\n", "reload": true, "mergeListByName": true }
      },
      {
        "action": "config.replace", "label": "整份替换 TOML 配置", "group": "配置下发",
        "description": "用完整 TOML 内容覆盖目标配置（frpc 走原生 API 或 SSH 回退，frps 走 SSH）。写入前自动保存历史备份，可回滚。",
        "kinds": ["frps", "frpc"], "risk": "high",
        "defaultParams": { "content": "", "reload": true, "restart": false }
      },
      {
        "action": "service.restart", "label": "SSH 重启系统服务", "group": "主机运维",
        "description": "通过 SSH 执行 systemctl restart <serviceName> 重启 systemd 服务（frps 改配置后或 frpc 进程重启使用）。",
        "kinds": ["frps", "frpc"], "risk": "high", "defaultParams": { "useSudo": false }
      },
      {
        "action": "frp.upgrade", "label": "批量升级 frp 版本", "group": "主机运维",
        "description": "通过 SSH 在已纳管且开启 SSH 的 frps / frpc 主机上下载并替换指定版本 frp 二进制：自动识别系统架构与原二进制路径，备份旧文件后原子替换，重启服务校验失败自动回滚。未纳管或未开启 SSH 的节点会在预检中跳过。",
        "kinds": ["frps", "frpc"], "risk": "high",
        "defaultParams": { "version": "", "binaryPath": "", "downloadBaseUrl": crate::upgrade::DEFAULT_UPGRADE_DOWNLOAD_BASE, "restart": true }
      },
      {
        "action": "frps.clearOffline", "label": "清理 frps 离线代理", "group": "主机运维",
        "description": "调用 frps DELETE /api/proxies?status=offline 清理离线状态的历史代理统计，不影响在线隧道。",
        "kinds": ["frps"], "risk": "low", "defaultParams": {}
      }
    ])
});

pub fn batch_actions_value() -> Value {
    META_JSON.clone()
}

pub fn batch_actions() -> Vec<BatchActionMeta> {
    serde_json::from_value(META_JSON.clone()).expect("valid batch action metadata")
}

pub fn action_meta(action: &str) -> Option<BatchActionMeta> {
    batch_actions().into_iter().find(|a| a.action == action)
}

pub fn normalize_options(raw: Option<&Value>) -> BatchOptions {
    let get = |k: &str| raw.and_then(|v| v.get(k));
    BatchOptions {
        concurrency: clamp_int(get("concurrency"), 1, 20, 5),
        stop_on_error: get("stopOnError").map(js_truthy).unwrap_or(false),
        timeout_ms: clamp_int(get("timeoutMs"), 1000, 120000, 15000),
        dry_run: get("dryRun").map(js_truthy).unwrap_or(false),
        retry_count: clamp_int(get("retryCount"), 0, 2, 0),
    }
}

fn random_secret_key() -> String {
    let mut b = [0u8; 10];
    rand::rngs::OsRng.fill_bytes(&mut b);
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("sk-{hex}")
}

static TEMPLATE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\{\s*([A-Za-z0-9_]+)\s*\}\}").expect("valid regex"));
static NAME_CLEAN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[^A-Za-z0-9_-]+").expect("valid regex"));

pub fn render_template_string(s: &str, ctx: &Map<String, Value>) -> String {
    let mut out = String::new();
    let mut last = 0usize;
    for caps in TEMPLATE_RE.captures_iter(s) {
        let m = caps.get(0).unwrap();
        out.push_str(&s[last..m.start()]);
        let key = caps.get(1).map(|c| c.as_str()).unwrap_or("");
        match ctx.get(key) {
            Some(v) if !v.is_null() => out.push_str(&js_string(v)),
            _ => out.push_str(m.as_str()),
        }
        last = m.end();
    }
    out.push_str(&s[last.min(s.len())..]);
    out
}

pub fn deep_merge_plain(base: &Value, patch: &Value) -> Map<String, Value> {
    let mut out = base.as_object().cloned().unwrap_or_default();
    let Some(patch_obj) = patch.as_object() else {
        return out;
    };
    for (k, v) in patch_obj {
        if v.is_null() {
            // JS undefined only skipped; explicit null assigned (JSON input has no undefined).
            out.insert(k.clone(), Value::Null);
            continue;
        }
        let both_plain = v.is_object() && out.get(k).map(|x| x.is_object()).unwrap_or(false);
        if both_plain {
            let merged = deep_merge_plain(out.get(k).unwrap(), v);
            out.insert(k.clone(), Value::Object(merged));
        } else {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

fn clean_proxy_name(raw: Option<&Value>, index: i64) -> String {
    let s = str_nullish_empty(raw);
    let trimmed = s.trim();
    let replaced = NAME_CLEAN_RE.replace_all(trimmed, "-");
    let stripped = replaced.trim_matches('-');
    let limited: String = stripped.chars().take(120).collect();
    if limited.is_empty() {
        format!("proxy-{index}")
    } else {
        limited
    }
}

fn optional_num(v: Option<&Value>) -> Result<Option<f64>, String> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.is_empty() => Ok(None),
        Some(val) => {
            let n = js_to_number(val);
            if !n.is_finite() {
                Err(format!("端口/数值参数无效：{}", js_string(val)))
            } else {
                Ok(Some(n))
            }
        }
    }
}

fn require_port(v: Option<&Value>, label: &str) -> Result<i64, String> {
    let n = optional_num(v)?;
    match n {
        Some(x) if x.fract() == 0.0 && x >= 1.0 && x <= 65535.0 => Ok(x as i64),
        _ => Err(format!("{label} 必须是 1-65535 的整数")),
    }
}

fn parse_string_list(v: Option<&Value>, ctx: Option<&Map<String, Value>>) -> Vec<String> {
    let raw: Vec<String> = match v {
        Some(Value::Array(arr)) => arr.iter().map(js_string).collect(),
        Some(Value::String(s)) if !s.trim().is_empty() => s.split(',').map(|s| s.to_string()).collect(),
        _ => Vec::new(),
    };
    raw.into_iter()
        .map(|item| {
            let t = item.trim().to_string();
            match ctx {
                Some(c) => render_template_string(&t, c),
                None => t,
            }
        })
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn template_ctx(node: &Map<String, Value>, index: i64) -> Map<String, Value> {
    let mut ctx = Map::new();
    let name = str_or_empty(node.get("name"));
    let id = str_or_empty(node.get("id"));
    let client_id = str_or_empty(node.get("clientId"));
    ctx.insert(
        "nodeName".to_string(),
        json!(if !name.is_empty() { name.clone() } else if !id.is_empty() { id } else { "node".to_string() }),
    );
    ctx.insert(
        "clientId".to_string(),
        json!(if !client_id.is_empty() { client_id } else if !name.is_empty() { name } else { "client".to_string() }),
    );
    ctx.insert("index".to_string(), json!(index));
    ctx.insert("index0".to_string(), json!(index - 1));
    ctx
}

pub fn build_store_proxy_from_template(
    params: &Map<String, Value>,
    node: &Map<String, Value>,
    index: i64,
    target_index: Option<i64>,
) -> Result<Value, String> {
    let ctx = template_ctx(node, index);
    let template_json = str_or_empty(params.get("templateJson")).trim().to_string();
    if !template_json.is_empty() {
        let rendered = render_template_string(&template_json, &ctx);
        let parsed: Value = serde_json::from_str(&rendered)
            .map_err(|e| format!("代理 JSON 模板解析失败：{e}"))?;
        if !parsed.is_object() {
            return Err("代理 JSON 模板必须是一个 JSON 对象".to_string());
        }
        let mut obj = parsed.as_object().cloned().unwrap_or_default();
        let raw_name = obj.get("name").filter(|v| js_truthy(v)).cloned().unwrap_or_else(|| {
            Value::String(render_template_string(&str_or_empty(params.get("nameTemplate")), &ctx))
        });
        obj.insert("name".to_string(), Value::String(clean_proxy_name(Some(&raw_name), index)));
        if !obj.get("type").map(|v| v.is_string()).unwrap_or(false) {
            let t = match params.get("type").filter(|v| js_truthy(v)) {
                Some(v) => js_string(v),
                None => "tcp".to_string(),
            };
            obj.insert("type".to_string(), Value::String(t));
        }
        return Ok(Value::Object(obj));
    }

    let type_str = str_or_empty(params.get("type")).to_lowercase();
    let type_str = if type_str.is_empty() { "tcp".to_string() } else { type_str };
    if !PROXY_TYPES.contains(&type_str.as_str()) {
        return Err(format!(
            "不支持的代理类型：{type_str}（支持 {}）",
            PROXY_TYPES.join("/")
        ));
    }

    let default_tmpl = "{{nodeName}}-proxy-{{index}}";
    let name_tmpl = match params.get("nameTemplate").filter(|v| js_truthy(v)) {
        Some(v) => js_string(v),
        None => default_tmpl.to_string(),
    };
    let name = clean_proxy_name(Some(&Value::String(render_template_string(&name_tmpl, &ctx))), index);

    let ip_tmpl = match params.get("localIP").filter(|v| js_truthy(v)) {
        Some(v) => js_string(v),
        None => "127.0.0.1".to_string(),
    };
    let local_ip = {
        let r = render_template_string(&ip_tmpl, &ctx).trim().to_string();
        if r.is_empty() { "127.0.0.1".to_string() } else { r }
    };
    let local_port = require_port(params.get("localPort"), "本地端口 localPort")?;
    let ti = target_index.unwrap_or(index - 1);

    let mut sub = Map::new();
    sub.insert("localIP".to_string(), Value::String(local_ip));
    sub.insert("localPort".to_string(), json!(local_port));

    if type_str == "tcp" || type_str == "udp" {
        let base_remote = require_port(params.get("remotePort"), "远端端口 remotePort")?;
        let raw_step = optional_num(params.get("portStep"))?;
        let step = raw_step.unwrap_or(1.0).trunc() as i64;
        let remote_port = base_remote as i64 + ti * step;
        if !(1..=65535).contains(&remote_port) {
            return Err(format!("第 {index} 个目标计算出的远端端口 {remote_port} 超出 1-65535 范围"));
        }
        sub.insert("remotePort".to_string(), json!(remote_port));
    } else if type_str == "http" || type_str == "https" || type_str == "tcpmux" {
        let domains = parse_string_list(params.get("customDomains"), Some(&ctx));
        let subdomain = if params.get("subdomain").map(js_truthy).unwrap_or(false) {
            render_template_string(&str_or_empty(params.get("subdomain")), &ctx).trim().to_string()
        } else {
            String::new()
        };
        if !domains.is_empty() {
            sub.insert("customDomains".to_string(), json!(domains));
        }
        if !subdomain.is_empty() {
            sub.insert("subdomain".to_string(), Value::String(subdomain));
        }
        if domains.is_empty() && !sub.contains_key("subdomain") {
            return Err(format!("{} 代理需要至少填写 customDomains（自定义域名）或 subdomain（子域名）", type_str.to_uppercase()));
        }
        if type_str == "tcpmux" {
            let mp = params.get("multiplexer").filter(|v| js_truthy(v)).map(js_string).unwrap_or_else(|| "httpconnect".to_string());
            sub.insert("multiplexer".to_string(), Value::String(mp));
        }
    } else if type_str == "stcp" || type_str == "sudp" || type_str == "xtcp" {
        let sk = if params.get("secretKey").map(js_truthy).unwrap_or(false) {
            render_template_string(&str_or_empty(params.get("secretKey")), &ctx).trim().to_string()
        } else {
            String::new()
        };
        sub.insert("secretKey".to_string(), Value::String(if sk.is_empty() { random_secret_key() } else { sk }));
        let allow = parse_string_list(params.get("allowUsers"), Some(&ctx));
        if !allow.is_empty() {
            sub.insert("allowUsers".to_string(), json!(allow));
        }
    }

    for field in ["useEncryption", "useCompression"] {
        let present = match params.get(field) {
            None => false,
            Some(Value::Null) => false,
            Some(Value::String(s)) if s.is_empty() => false,
            Some(_) => true,
        };
        if present {
            let mut transport = sub.get("transport").and_then(|v| v.as_object().cloned()).unwrap_or_default();
            transport.insert(field.to_string(), Value::Bool(params.get(field).map(js_truthy).unwrap_or(false)));
            sub.insert("transport".to_string(), Value::Object(transport));
        }
    }

    let mut root = Map::new();
    root.insert("name".to_string(), Value::String(name));
    root.insert("type".to_string(), Value::String(type_str.clone()));
    root.insert(type_str, Value::Object(sub));
    let built = build_proxy_definition(&Value::Object(root), None, None);
    validate_proxy_definition_opts(&built, Some(true)).map_err(|e| e.message)
}

pub fn build_store_visitor_from_template(
    params: &Map<String, Value>,
    node: &Map<String, Value>,
    index: i64,
    target_index: Option<i64>,
) -> Result<Value, String> {
    let ctx = template_ctx(node, index);
    let template_json = str_or_empty(params.get("templateJson")).trim().to_string();
    if !template_json.is_empty() {
        let rendered = render_template_string(&template_json, &ctx);
        let parsed: Value = serde_json::from_str(&rendered)
            .map_err(|e| format!("Visitor JSON 模板解析失败：{e}"))?;
        if !parsed.is_object() {
            return Err("Visitor JSON 模板必须是一个 JSON 对象".to_string());
        }
        let fallback_type = params.get("type").filter(|v| js_truthy(v)).map(js_string).unwrap_or_else(|| "stcp".to_string());
        let mut obj = build_visitor_definition(&parsed, Some(&fallback_type), None)
            .as_object()
            .cloned()
            .unwrap_or_default();
        let raw_name = parsed.get("name").filter(|v| js_truthy(v)).cloned().unwrap_or_else(|| {
            Value::String(render_template_string(&str_or_empty(params.get("nameTemplate")), &ctx))
        });
        let name_str = clean_proxy_name(Some(&raw_name), index);
        let name_final = if name_str.is_empty() { format!("visitor-{index}") } else { name_str };
        obj.insert("name".to_string(), Value::String(name_final));
        return validate_visitor_definition(&Value::Object(obj)).map_err(|e| e.message);
    }

    let type_str = str_or_empty(params.get("type")).to_lowercase();
    let type_str = if type_str.is_empty() { "stcp".to_string() } else { type_str };
    if !VISITOR_TYPES.contains(&type_str.as_str()) {
        return Err(format!("不支持的 Visitor 类型：{type_str}（仅支持 stcp / sudp / xtcp）"));
    }
    let name_tmpl = match params.get("nameTemplate").filter(|v| js_truthy(v)) {
        Some(v) => js_string(v),
        None => "{{nodeName}}-visit-{{index}}".to_string(),
    };
    let name = clean_proxy_name(Some(&Value::String(render_template_string(&name_tmpl, &ctx))), index);
    let server_name = render_template_string(&str_or_empty(params.get("serverName")), &ctx).trim().to_string();
    if server_name.is_empty() {
        return Err("Visitor 必须填写目标代理名称 serverName（支持 {{nodeName}} 等占位符）".to_string());
    }
    let server_user = if params.get("serverUser").map(js_truthy).unwrap_or(false) {
        render_template_string(&str_or_empty(params.get("serverUser")), &ctx).trim().to_string()
    } else {
        String::new()
    };
    let sk_raw = if params.get("secretKey").map(js_truthy).unwrap_or(false) {
        render_template_string(&str_or_empty(params.get("secretKey")), &ctx).trim().to_string()
    } else {
        String::new()
    };
    let bind_tmpl = match params.get("bindAddr").filter(|v| js_truthy(v)) {
        Some(v) => js_string(v),
        None => "127.0.0.1".to_string(),
    };
    let bind_addr_r = render_template_string(&bind_tmpl, &ctx).trim().to_string();
    let bind_addr = if bind_addr_r.is_empty() { "127.0.0.1".to_string() } else { bind_addr_r };
    let bind_base = require_port(params.get("bindPort"), "本地监听端口 bindPort")?;
    // TS: params.bindPortStep !== undefined ? params.bindPortStep : params.portStep
    let raw_step = match params.get("bindPortStep") {
        Some(v) => optional_num(Some(v))?,
        None => optional_num(params.get("portStep"))?,
    };
    let step = raw_step.unwrap_or(0.0).trunc() as i64;
    let ti = target_index.unwrap_or(index - 1);
    let bind_port = bind_base + ti * step;
    if !(1..=65535).contains(&bind_port) {
        return Err(format!("第 {index} 个目标计算出的 bindPort {bind_port} 超出 1-65535 范围"));
    }

    let mut sub = Map::new();
    sub.insert("serverName".to_string(), Value::String(server_name));
    sub.insert("bindAddr".to_string(), Value::String(bind_addr));
    sub.insert("bindPort".to_string(), json!(bind_port));
    if !sk_raw.is_empty() {
        sub.insert("secretKey".to_string(), Value::String(sk_raw));
    }
    if !server_user.is_empty() {
        sub.insert("serverUser".to_string(), Value::String(server_user));
    }
    if type_str == "xtcp" {
        let proto = params.get("protocol").filter(|v| js_truthy(v)).map(js_string).unwrap_or_else(|| "quic".to_string());
        sub.insert("protocol".to_string(), Value::String(proto.trim().to_lowercase()));
        if params.contains_key("keepTunnelOpen") {
            sub.insert("keepTunnelOpen".to_string(), Value::Bool(params.get("keepTunnelOpen").map(js_truthy).unwrap_or(false)));
        }
        for k in ["maxRetriesAnHour", "minRetryInterval", "fallbackTimeoutMs"] {
            if let Some(n) = optional_num(params.get(k))? {
                sub.insert(k.to_string(), json!(n));
            }
        }
        if params.get("fallbackTo").map(js_truthy).unwrap_or(false) {
            sub.insert("fallbackTo".to_string(), Value::String(render_template_string(&str_or_empty(params.get("fallbackTo")), &ctx).trim().to_string()));
        }
    }

    let mut root = Map::new();
    root.insert("name".to_string(), Value::String(name));
    root.insert("type".to_string(), Value::String(type_str.clone()));
    root.insert(type_str, Value::Object(sub));
    let built = build_visitor_definition(&Value::Object(root), None, None);
    validate_visitor_definition(&built).map_err(|e| e.message)
}

fn resolve_target_nodes(input: &Map<String, Value>, all: &[NodeDto]) -> Vec<NodeDto> {
    if let Some(Value::Array(ids)) = input.get("targetIds") {
        if !ids.is_empty() {
            let by_id: HashMap<&str, &NodeDto> = all.iter().map(|n| (n.id.as_str(), n)).collect();
            let mut seen = HashSet::new();
            let mut out = Vec::new();
            for id_v in ids {
                let id = js_string(id_v);
                if !seen.insert(id.clone()) {
                    continue;
                }
                if let Some(n) = by_id.get(id.as_str()) {
                    out.push((*n).clone());
                }
            }
            return out;
        }
    }

    let Some(sel) = input.get("selector").and_then(|v| v.as_object()) else {
        return Vec::new();
    };
    let arr_strs = |key: &str| -> Vec<String> {
        sel.get(key)
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().map(js_string).collect())
            .unwrap_or_default()
    };
    let cluster_ids = arr_strs("clusterIds");
    let kinds = arr_strs("kinds");
    let statuses = arr_strs("status");
    let tags = arr_strs("tags");
    if cluster_ids.is_empty() && kinds.is_empty() && statuses.is_empty() && tags.is_empty() {
        return Vec::new();
    }
    all.iter()
        .filter(|n| {
            if !cluster_ids.is_empty() && !cluster_ids.contains(&n.cluster_id) {
                return false;
            }
            if !kinds.is_empty() && !kinds.contains(&n.kind) {
                return false;
            }
            if !statuses.is_empty() && !statuses.contains(&n.status) {
                return false;
            }
            if !tags.is_empty() && !tags.iter().any(|t| n.tags.contains(t)) {
                return false;
            }
            true
        })
        .cloned()
        .collect()
}

pub fn preflight_batch_value(input: &Value, all_nodes: &[NodeDto]) -> CoreResult<Value> {
    let input_map = input.as_object().cloned().unwrap_or_default();
    let action_raw = input.get("action").map(js_string).unwrap_or_else(|| "undefined".to_string());
    let meta = action_meta(&action_raw)
        .ok_or_else(|| CoreError::bad_request(format!("不支持的批量动作：{action_raw}")))?;
    let params = input.get("params").and_then(|v| v.as_object()).cloned().unwrap_or_default();
    let targets = resolve_target_nodes(&input_map, all_nodes);

    let mut items = Vec::new();
    for (pos_idx, node) in targets.iter().enumerate() {
        let pos = (pos_idx + 1) as i64;
        let ti = pos_idx as i64;
        let mut eligible = meta.kinds.contains(&node.kind);
        let mut reason: Option<String> = if !eligible {
            Some(format!("仅适用于 {} 节点", meta.kinds.join(" / ")))
        } else {
            None
        };
        let mut resolved = params.clone();

        if eligible {
            let eval = |resolved: &mut Map<String, Value>| -> Result<(), String> {
                if action_raw == "service.restart" {
                    if !node.ssh_enabled {
                        return Err("未启用 SSH 托管，无法重启系统服务".to_string());
                    }
                    *resolved = params.clone();
                } else if action_raw == "frp.upgrade" {
                    let node_info = json!({
                        "kind": node.kind, "sshEnabled": node.ssh_enabled,
                        "serviceName": node.service_name, "useSudo": node.use_sudo
                    });
                    let r = resolve_upgrade_params(&Value::Object(params.clone()), &node_info).map_err(|e| e.message)?;
                    let rv = serde_json::to_value(r).unwrap_or(Value::Object(Map::new()));
                    let mut merged = params.clone();
                    if let Some(ro) = rv.as_object() {
                        for (k, v) in ro {
                            merged.insert(k.clone(), v.clone());
                        }
                    }
                    *resolved = merged;
                } else if action_raw == "frps.clearOffline" {
                    *resolved = params.clone();
                } else if (action_raw == "config.merge" || action_raw == "config.replace") && node.kind == "frps" {
                    if !node.ssh_enabled {
                        return Err("frps 修改配置需启用 SSH 托管（frps 原生 API 不支持写配置）".to_string());
                    }
                }

                if action_raw == "frpc.reload" || action_raw == "frpc.stop" {
                    *resolved = params.clone();
                } else if action_raw == "proxy.create" {
                    if node.capabilities.api && !node.capabilities.store {
                        return Err("Store 未开启（需在 frpc.toml 配置 store.path）".to_string());
                    }
                    let node_val = serde_json::to_value(node).unwrap();
                    let node_map = node_val.as_object().cloned().unwrap_or_default();
                    let proxy = build_store_proxy_from_template(&params, &node_map, pos, Some(ti))?;
                    let mut m = params.clone();
                    m.insert("proxy".to_string(), proxy);
                    *resolved = m;
                } else if action_raw == "proxy.update" {
                    if node.capabilities.api && !node.capabilities.store {
                        return Err("Store 未开启（需在 frpc.toml 配置 store.path）".to_string());
                    }
                    let names = parse_string_list(params.get("names"), None);
                    let prefix = str_or_empty(params.get("namePrefix")).trim().to_string();
                    if names.is_empty() && prefix.is_empty() {
                        return Err("请填写要匹配的 Store 代理名称（names）或前缀（namePrefix）".to_string());
                    }
                    let rp = optional_num(params.get("remotePort"))?;
                    let lp = optional_num(params.get("localPort"))?;
                    let allow_arr = params.get("allowUsers").and_then(|v| v.as_array()).map(|a| !a.is_empty()).unwrap_or(false);
                    let cd_str = params.get("customDomains").and_then(|v| v.as_str()).map(|s| !s.trim().is_empty()).unwrap_or(false);
                    let cd_arr = params.get("customDomains").and_then(|v| v.as_array()).map(|a| !a.is_empty()).unwrap_or(false);
                    let has_mod = rp.is_some()
                        || lp.is_some()
                        || !str_or_empty(params.get("localIP")).trim().is_empty()
                        || !str_or_empty(params.get("secretKey")).trim().is_empty()
                        || !str_or_empty(params.get("allowUsers")).trim().is_empty()
                        || allow_arr
                        || cd_str
                        || cd_arr;
                    if !has_mod {
                        return Err("批量更新至少需修改一项字段（remotePort / localPort / localIP / customDomains / secretKey / allowUsers）".to_string());
                    }
                    if rp.is_some() {
                        require_port(params.get("remotePort"), "remotePort")?;
                    }
                    if lp.is_some() {
                        require_port(params.get("localPort"), "localPort")?;
                    }
                    *resolved = params.clone();
                } else if action_raw == "proxy.delete" {
                    if node.capabilities.api && !node.capabilities.store {
                        return Err("Store 未开启（需在 frpc.toml 配置 store.path）".to_string());
                    }
                    let names = parse_string_list(params.get("names"), None);
                    let prefix = str_or_empty(params.get("namePrefix")).trim().to_string();
                    if names.is_empty() && prefix.is_empty() {
                        return Err("请填写要删除的 Store 代理名称或前缀".to_string());
                    }
                    *resolved = params.clone();
                } else if action_raw == "visitor.create" {
                    if node.capabilities.api && !node.capabilities.store {
                        return Err("Store 未开启（需在 frpc.toml 配置 store.path；也可改用 config.merge 下发 [[visitors]]）".to_string());
                    }
                    let node_val = serde_json::to_value(node).unwrap();
                    let node_map = node_val.as_object().cloned().unwrap_or_default();
                    let visitor = build_store_visitor_from_template(&params, &node_map, pos, Some(ti))?;
                    let mut m = params.clone();
                    m.insert("visitor".to_string(), visitor);
                    *resolved = m;
                } else if action_raw == "visitor.update" {
                    if node.capabilities.api && !node.capabilities.store {
                        return Err("Store 未开启（需在 frpc.toml 配置 store.path）".to_string());
                    }
                    let names = parse_string_list(params.get("names"), None);
                    let prefix = str_or_empty(params.get("namePrefix")).trim().to_string();
                    if names.is_empty() && prefix.is_empty() {
                        return Err("请填写要匹配的 Store Visitor 名称（names）或前缀（namePrefix）".to_string());
                    }
                    let bp = optional_num(params.get("bindPort"))?;
                    let keep_bool = params.get("keepTunnelOpen").map(|v| v.is_boolean()).unwrap_or(false);
                    let enabled_bool = params.get("enabled").map(|v| v.is_boolean()).unwrap_or(false);
                    let has_mod = !str_nullish_empty(params.get("secretKey")).trim().is_empty()
                        || !str_nullish_empty(params.get("serverName")).trim().is_empty()
                        || !str_nullish_empty(params.get("serverUser")).trim().is_empty()
                        || !str_nullish_empty(params.get("bindAddr")).trim().is_empty()
                        || bp.is_some()
                        || !str_or_empty(params.get("protocol")).trim().is_empty()
                        || keep_bool
                        || enabled_bool;
                    if !has_mod {
                        return Err("批量更新 Visitor 至少需修改一项字段（secretKey / serverName / serverUser / bindAddr / bindPort / protocol / keepTunnelOpen）".to_string());
                    }
                    if bp.is_some() {
                        require_port(params.get("bindPort"), "bindPort")?;
                    }
                    *resolved = params.clone();
                } else if action_raw == "visitor.delete" {
                    if node.capabilities.api && !node.capabilities.store {
                        return Err("Store 未开启（需在 frpc.toml 配置 store.path）".to_string());
                    }
                    let names = parse_string_list(params.get("names"), None);
                    let prefix = str_or_empty(params.get("namePrefix")).trim().to_string();
                    if names.is_empty() && prefix.is_empty() {
                        return Err("请填写要删除的 Store Visitor 名称或前缀".to_string());
                    }
                    *resolved = params.clone();
                } else if action_raw == "config.merge" {
                    let patch_toml = str_or_empty(params.get("patchToml"));
                    if patch_toml.trim().is_empty() {
                        return Err("TOML 合并片段 patchToml 不能为空".to_string());
                    }
                    let patch_val = match parse_toml(&patch_toml) {
                        Ok(v) => toml_to_json(&v),
                        Err(e) => return Err(format!("patchToml 语法错误：{}", e.message)),
                    };
                    let mut m = params.clone();
                    m.insert("patch".to_string(), patch_val);
                    let reload = match params.get("reload") {
                        Some(v) => js_truthy(v),
                        None => node.kind == "frpc",
                    };
                    let restart = match params.get("restart") {
                        Some(v) => js_truthy(v),
                        None => node.kind == "frps",
                    };
                    m.insert("reload".to_string(), json!(reload));
                    m.insert("restart".to_string(), json!(restart));
                    *resolved = m;
                } else if action_raw == "config.replace" {
                    let content = str_or_empty(params.get("content"));
                    if content.trim().is_empty() {
                        return Err("完整 TOML 配置 content 不能为空".to_string());
                    }
                    match validate_toml(&content) {
                        Ok(_) => {
                            let mut m = params.clone();
                            let reload = match params.get("reload") {
                                Some(v) => js_truthy(v),
                                None => node.kind == "frpc",
                            };
                            let restart = match params.get("restart") {
                                Some(v) => js_truthy(v),
                                None => node.kind == "frps",
                            };
                            m.insert("reload".to_string(), json!(reload));
                            m.insert("restart".to_string(), json!(restart));
                            *resolved = m;
                        }
                        Err(e) => return Err(format!("content TOML 语法错误：{}", e.message)),
                    }
                }
                Ok(())
            };

            if let Err(msg) = eval(&mut resolved) {
                eligible = false;
                reason = Some(msg);
            }
        }

        let mut item = Map::new();
        item.insert("nodeId".to_string(), json!(node.id));
        item.insert("nodeName".to_string(), json!(node.name));
        item.insert("kind".to_string(), json!(node.kind));
        item.insert("eligible".to_string(), json!(eligible));
        if let Some(r) = &reason {
            item.insert("reason".to_string(), json!(r));
        }
        item.insert("resolvedParams".to_string(), Value::Object(resolved));
        items.push(Value::Object(item));
    }

    let eligible_count = items
        .iter()
        .filter(|it| it.get("eligible").and_then(|v| v.as_bool()).unwrap_or(false))
        .count() as i64;
    let total = items.len() as i64;
    Ok(json!({
        "total": total,
        "eligible": eligible_count,
        "skipped": total - eligible_count,
        "items": items,
    }))
}

// Central routes registered after runner handlers are attached below.
use crate::api::HandlerFn;
pub fn routes() -> Vec<(&'static str, &'static str, HandlerFn)> {
    runner::routes()
}

