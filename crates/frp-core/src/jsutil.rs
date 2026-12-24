use chrono::{SecondsFormat, Utc};
use serde_json::{Map, Value};
use std::collections::HashSet;
use uuid::Uuid;

/// ISO-8601 UTC with exactly three millisecond digits and trailing Z (JS Date#toISOString).
pub fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

pub fn uuid() -> String {
    Uuid::new_v4().to_string()
}

/// JS `String(value)` for JSON values (missing/undefined handled by caller).
pub fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                i.to_string()
            } else if let Some(u) = n.as_u64() {
                u.to_string()
            } else if let Some(f) = n.as_f64() {
                if f.is_finite() && f.fract() == 0.0 && f.abs() < 1e21 {
                    format!("{:.0}", f)
                } else {
                    f.to_string()
                }
            } else {
                n.to_string()
            }
        }
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .map(|v| match v {
                Value::Null => String::new(),
                other => js_string(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

pub trait IntoOptValue<'a> {
    fn into_opt_value(self) -> Option<&'a Value>;
}
impl<'a> IntoOptValue<'a> for Option<&'a Value> {
    fn into_opt_value(self) -> Option<&'a Value> {
        self
    }
}
impl<'a> IntoOptValue<'a> for &'a Value {
    fn into_opt_value(self) -> Option<&'a Value> {
        Some(self)
    }
}

/// Mirrors `String(v || '')` used heavily in the Express handlers. Accepts `Option<&Value>` or `&Value`.
pub fn str_or_empty<'a, T: IntoOptValue<'a>>(value: T) -> String {
    match value.into_opt_value() {
        None => String::new(),
        Some(v) if !js_truthy(v) => String::new(),
        Some(v) => js_string(v),
    }
}

/// JS `Math.round` (halfway cases round toward +infinity).
pub fn js_round(n: f64) -> f64 {
    if !n.is_finite() {
        return n;
    }
    (n + 0.5).floor()
}

/// Mirrors `String(v ?? '')` (keeps false/0 as "false"/"0", only null/missing -> "").
pub fn str_nullish_empty(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(v) => js_string(v),
    }
}

pub fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub fn bool_or(value: Option<&Value>, fallback: bool) -> bool {
    match value {
        None => fallback,
        Some(v) => js_truthy(v),
    }
}

/// JS `Boolean(v)` or fallback only when undefined (`v === undefined ? fallback : Boolean(v)`).
pub fn bool_defined(value: Option<&Value>, fallback: bool) -> bool {
    match value {
        None => fallback,
        Some(v) => js_truthy(v),
    }
}

/// JS `Number(value)` (NaN on invalid strings).
pub fn js_to_number(value: &Value) -> f64 {
    match value {
        Value::Null => 0.0,
        Value::Bool(b) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => parse_js_float(s),
        Value::Array(arr) => {
            if arr.is_empty() {
                0.0
            } else if arr.len() == 1 {
                js_to_number(&arr[0])
            } else {
                f64::NAN
            }
        }
        Value::Object(_) => f64::NAN,
    }
}

fn parse_js_float(s: &str) -> f64 {
    let t = s.trim();
    if t.is_empty() {
        return 0.0;
    }
    if let Some(hex) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
        return u64::from_str_radix(hex, 16)
            .map(|v| v as f64)
            .unwrap_or(f64::NAN);
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    t.parse::<f64>().unwrap_or(f64::NAN)
}

/// Mirrors `toNumber` in frp/httpClient.ts.
pub fn to_number(value: Option<&Value>, fallback: f64) -> f64 {
    match value {
        Some(Value::Number(n)) => n.as_f64().filter(|f| f.is_finite()).unwrap_or(fallback),
        Some(Value::String(s)) if !s.trim().is_empty() => {
            let n = parse_js_float(s);
            if n.is_finite() {
                n
            } else {
                fallback
            }
        }
        _ => fallback,
    }
}

/// Mirrors `app.ts` `qstr`.
pub fn qstr(value: Option<&Value>) -> String {
    match value {
        Some(Value::Array(arr)) => str_nullish_empty(arr.first()).trim().to_string(),
        other => str_nullish_empty(other).trim().to_string(),
    }
}

pub fn body_obj(body: &Value) -> Map<String, Value> {
    body.as_object().cloned().unwrap_or_default()
}

/// Mirrors `parseTags` in server/app.ts.
pub fn parse_tags(value: Option<&Value>) -> Vec<String> {
    let raw: Vec<String> = match value {
        Some(Value::Array(arr)) => arr.iter().map(js_string).collect(),
        Some(Value::String(s)) => s.split(',').map(|s| s.to_string()).collect(),
        _ => Vec::new(),
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in raw {
        let t = item.trim().to_string();
        if t.is_empty() {
            continue;
        }
        if seen.insert(t.clone()) {
            out.push(t);
            if out.len() >= 30 {
                break;
            }
        }
    }
    out
}

/// Mirrors `normalizeOptions` `clampInt` using `Math.trunc(Number(v))`.
pub fn clamp_int(value: Option<&Value>, min: i64, max: i64, default: i64) -> i64 {
    let n = value.map(js_to_number).unwrap_or(f64::NAN);
    if !n.is_finite() {
        return default;
    }
    let t = n.trunc() as i64;
    t.clamp(min, max)
}

/// Truncate string by JavaScript UTF-16 code units like `.slice(0, max_units)`.
pub fn utf16_prefix(s: &str, max_units: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(max_units).collect();
    String::from_utf16_lossy(&units)
}

pub fn json_stringify_compact(v: &Value) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "null".to_string())
}
