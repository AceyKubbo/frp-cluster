use super::HandlerFn;
use percent_encoding::percent_decode_str;
use std::collections::HashMap;

#[derive(Debug, Clone)]
enum Seg {
    Lit(String),
    Param(String),
}

struct RouteEntry {
    method: String,
    pattern: String,
    segments: Vec<Seg>,
    static_count: usize,
    order: usize,
    handler: HandlerFn,
}

pub struct Router {
    routes: Vec<RouteEntry>,
}

impl Router {
    pub fn new(routes: Vec<(&'static str, &'static str, HandlerFn)>) -> Self {
        let mut entries: Vec<RouteEntry> = routes
            .into_iter()
            .enumerate()
            .map(|(order, (method, pattern, handler))| {
                let normalized = normalize_pattern(pattern);
                let parts: Vec<&str> = if normalized == "/" {
                    Vec::new()
                } else {
                    normalized.trim_start_matches('/').split('/').collect()
                };
                let mut segments = Vec::with_capacity(parts.len());
                let mut static_count = 0usize;
                for p in parts {
                    if let Some(name) = p.strip_prefix(':') {
                        segments.push(Seg::Param(name.to_string()));
                    } else {
                        static_count += 1;
                        segments.push(Seg::Lit(p.to_string()));
                    }
                }
                RouteEntry {
                    method: method.to_uppercase(),
                    pattern: normalized,
                    segments,
                    static_count,
                    order,
                    handler,
                }
            })
            .collect();
        entries.sort_by(|a, b| {
            b.static_count
                .cmp(&a.static_count)
                .then(a.segments.len().cmp(&b.segments.len()))
                .then(a.order.cmp(&b.order))
        });
        Self { routes: entries }
    }

    pub fn find(&self, method: &str, path: &str) -> Option<(HandlerFn, HashMap<String, String>)> {
        let method = method.to_uppercase();
        let path = normalize_pattern(path);
        let parts: Vec<&str> = if path == "/" {
            Vec::new()
        } else {
            path.trim_start_matches('/').split('/').collect()
        };
        for entry in &self.routes {
            if entry.method != method || entry.segments.len() != parts.len() {
                continue;
            }
            let mut params = HashMap::new();
            let mut ok = true;
            for (seg, raw_part) in entry.segments.iter().zip(parts.iter()) {
                match seg {
                    Seg::Lit(lit) => {
                        // Literal patterns in route definitions are ASCII; compare against decoded segment too.
                        let decoded = percent_decode_str(raw_part).decode_utf8_lossy();
                        if lit != raw_part && lit != &decoded {
                            ok = false;
                            break;
                        }
                    }
                    Seg::Param(name) => {
                        if raw_part.is_empty() {
                            ok = false;
                            break;
                        }
                        let decoded = percent_decode_str(raw_part).decode_utf8_lossy().into_owned();
                        params.insert(name.clone(), decoded);
                    }
                }
            }
            if ok {
                let _ = &entry.pattern;
                return Some((entry.handler.clone(), params));
            }
        }
        None
    }

    pub fn patterns(&self) -> Vec<(String, String)> {
        self.routes
            .iter()
            .map(|r| (r.method.clone(), r.pattern.clone()))
            .collect()
    }
}

pub fn normalize_pattern(path: &str) -> String {
    if path.len() > 1 {
        let trimmed = path.trim_end_matches('/');
        if trimmed.is_empty() {
            "/".to_string()
        } else {
            trimmed.to_string()
        }
    } else {
        path.to_string()
    }
}
