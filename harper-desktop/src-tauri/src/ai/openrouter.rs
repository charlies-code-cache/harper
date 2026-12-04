//! OpenRouter backend: OpenAI-style chat completions with provider routing preferences
//! (zero data retention, data collection, sort, order/only/ignore) built from [`AiConfig`].

use std::{
    collections::{HashMap, HashSet},
    sync::Mutex,
    time::Duration,
};

use serde::Serialize;
use serde_json::{Map, Value, json};

use super::{AiConfig, prompts::PromptSpec};

pub const API: &str = "https://openrouter.ai/api/v1";

/// Cost of the most recent completion, in dollars, for the settings "Test" button.
static LAST_COST: Mutex<Option<f64>> = Mutex::new(None);

pub fn take_last_cost() -> Option<f64> {
    LAST_COST.lock().ok().and_then(|mut c| c.take())
}

fn slugs(list: &str) -> Vec<String> {
    list.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

/// The `provider` routing object; empty settings are left out.
pub fn provider_preferences(c: &AiConfig) -> Value {
    let mut p = Map::new();
    p.insert(
        "allow_fallbacks".into(),
        json!(c.openrouter_allow_fallbacks),
    );
    p.insert(
        "require_parameters".into(),
        json!(c.openrouter_require_parameters),
    );
    if c.openrouter_zdr {
        p.insert("zdr".into(), json!(true));
    }
    if c.openrouter_deny_data_collection {
        p.insert("data_collection".into(), json!("deny"));
    }
    if !c.openrouter_sort.is_empty() {
        p.insert("sort".into(), json!(c.openrouter_sort));
    }
    for (key, list) in [
        ("order", &c.openrouter_order),
        ("only", &c.openrouter_only),
        ("ignore", &c.openrouter_ignore),
    ] {
        let s = slugs(list);
        if !s.is_empty() {
            p.insert(key.into(), json!(s));
        }
    }
    Value::Object(p)
}

/// Recursively merges `extra` into `base`; arrays and scalars in `extra` replace.
pub fn deep_merge(base: &mut Value, extra: &Value) {
    match (base, extra) {
        (Value::Object(b), Value::Object(e)) => {
            for (k, v) in e {
                match b.get_mut(k) {
                    Some(cur) if cur.is_object() && v.is_object() => deep_merge(cur, v),
                    _ => {
                        b.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        (b, e) => *b = e.clone(),
    }
}

/// Parses the advanced JSON field.
pub fn parse_extra_json(raw: &str) -> Result<Value, String> {
    if raw.trim().is_empty() {
        return Ok(json!({}));
    }
    let v: Value = serde_json::from_str(raw)
        .map_err(|_| "Extra request JSON is not valid JSON.".to_string())?;
    if !v.is_object() {
        return Err("Extra request JSON must be an object.".into());
    }
    Ok(v)
}

/// Per-model workarounds learned from OpenRouter errors: some thinking models (GLM 5.3 Flash)
/// refuse `reasoning.effort: none`, and some (Claude Haiku 5.5) reject `temperature`, which with
/// "require parameter support" on leaves no endpoint at all.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Adaptation {
    pub minimal_reasoning: bool,
    pub drop_temperature: bool,
}

static ADAPTATIONS: Mutex<Option<HashMap<String, Adaptation>>> = Mutex::new(None);

fn remembered(model: &str) -> Adaptation {
    ADAPTATIONS
        .lock()
        .ok()
        .and_then(|m| m.as_ref().and_then(|m| m.get(model).copied()))
        .unwrap_or_default()
}

fn remember(model: &str, adapt: Adaptation) {
    if let Ok(mut m) = ADAPTATIONS.lock() {
        m.get_or_insert_with(HashMap::new)
            .insert(model.to_string(), adapt);
    }
}

/// The workaround to retry with after a failed request, or `None` when retrying would not help.
pub fn adapt_after_error(
    c: &AiConfig,
    status: u16,
    message: &str,
    current: Adaptation,
) -> Option<Adaptation> {
    let msg = message.to_lowercase();
    if msg.contains("reasoning is mandatory")
        && c.openrouter_reasoning == "none"
        && !current.minimal_reasoning
    {
        return Some(Adaptation {
            minimal_reasoning: true,
            ..current
        });
    }
    if status == 404
        && msg.contains("no endpoints found that can handle the requested parameters")
        && !current.drop_temperature
    {
        return Some(Adaptation {
            drop_temperature: true,
            ..current
        });
    }
    None
}

pub fn body(
    c: &AiConfig,
    spec: &PromptSpec,
    temperature: f32,
    adapt: Adaptation,
) -> Result<Value, String> {
    let effort = if c.openrouter_reasoning == "none" && adapt.minimal_reasoning {
        "minimal"
    } else {
        c.openrouter_reasoning.as_str()
    };
    let mut body = json!({
        "model": c.openrouter_model.trim(),
        "messages": spec.messages,
        // Reasoning tokens count against max_tokens, so leave room when the model may think.
        "max_tokens": spec.num_predict + if effort == "none" { 0 } else { 2048 },
        "response_format": {
            "type": "json_schema",
            "json_schema": { "name": "harper_plus", "strict": false, "schema": spec.format },
        },
        "provider": provider_preferences(c),
    });
    if !adapt.drop_temperature {
        body["temperature"] = json!(temperature);
    }
    if effort != "default" && !effort.is_empty() {
        body["reasoning"] = json!({ "effort": effort, "exclude": true });
    }
    deep_merge(&mut body, &parse_extra_json(&c.openrouter_extra_json)?);
    Ok(body)
}

/// Sends one prompt and returns the assistant message text.
pub fn chat(
    client: &reqwest::blocking::Client,
    c: &AiConfig,
    spec: PromptSpec,
    temperature: f32,
) -> Result<String, String> {
    if c.openrouter_api_key.trim().is_empty() {
        return Err("Add an OpenRouter API key in Harper settings.".into());
    }
    if c.openrouter_model.trim().is_empty() {
        return Err("Choose an OpenRouter model in Harper settings.".into());
    }
    let model = c.openrouter_model.trim();
    let mut adapt = remembered(model);
    let (status, value) = loop {
        let res = client
            .post(format!("{API}/chat/completions"))
            .bearer_auth(c.openrouter_api_key.trim())
            .header(
                "HTTP-Referer",
                "https://github.com/charlies-code-cache/harper",
            )
            .header("X-Title", "Harper Plus")
            .json(&body(c, &spec, temperature, adapt)?)
            .send()
            .map_err(|e| {
                if e.is_connect() || e.is_timeout() {
                    "OpenRouter is not reachable (offline?).".to_string()
                } else {
                    e.to_string()
                }
            })?;
        let status = res.status();
        let value: Value = res.json().map_err(|e| e.to_string())?;
        if status.is_success() {
            break (status, value);
        }
        let msg = value["error"]["message"].as_str().unwrap_or("");
        match adapt_after_error(c, status.as_u16(), msg, adapt) {
            // Remember the workaround so later requests to this model skip the failing attempt.
            Some(next) => {
                adapt = next;
                remember(model, adapt);
            }
            None => break (status, value),
        }
    };
    if !status.is_success() {
        let msg = value["error"]["message"].as_str();
        let raw = value["error"]["metadata"]["raw"]
            .as_str()
            .map(|r| format!(" ({})", r.chars().take(200).collect::<String>()))
            .unwrap_or_default();
        return Err(match msg {
            Some(m) => format!("OpenRouter: {m}{raw}"),
            None => format!("OpenRouter returned HTTP {status}"),
        });
    }
    if let Some(cost) = value["usage"]["cost"].as_f64()
        && let Ok(mut last) = LAST_COST.lock()
    {
        *last = Some(cost);
    }
    let choice = &value["choices"][0];
    if let Some(m) = choice["error"]["message"].as_str() {
        return Err(format!("OpenRouter: {m}"));
    }
    match choice["message"]["content"].as_str() {
        Some(t) if !t.trim().is_empty() => Ok(t.to_string()),
        _ if choice["finish_reason"] == "length" => Err("The model ran out of tokens.".into()),
        _ => Err("The model returned an empty answer.".into()),
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ModelInfo {
    pub id: String,
    /// Price summary, e.g. "$0.1 in / $0.5 out per M".
    pub label: String,
}

fn price(n: f64) -> String {
    if n < 1.0 {
        let s = format!("{n:.3}");
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    } else {
        format!("{n:.2}")
    }
}

/// Models with structured output support, limited to ones with a ZDR endpoint when `zdr`.
pub fn list_models(zdr: bool) -> Result<Vec<ModelInfo>, String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;
    let get = |path: &str| -> Result<Value, String> {
        client
            .get(format!("{API}{path}"))
            .send()
            .map_err(|e| e.to_string())?
            .json::<Value>()
            .map_err(|e| e.to_string())
    };
    let models = get("/models")?;
    let zdr_ids: Option<HashSet<String>> = if zdr {
        get("/endpoints/zdr").ok().map(|z| {
            z["data"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|e| e["model_id"].as_str().map(str::to_string))
                .collect()
        })
    } else {
        None
    };
    let mut out: Vec<ModelInfo> = models["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| {
            let id = m["id"].as_str()?.to_string();
            let params: Vec<&str> = m["supported_parameters"]
                .as_array()?
                .iter()
                .filter_map(Value::as_str)
                .collect();
            if !params.contains(&"response_format") && !params.contains(&"structured_outputs") {
                return None;
            }
            if let Some(ids) = &zdr_ids
                && !ids.contains(&id)
            {
                return None;
            }
            let p = |k: &str| {
                m["pricing"][k]
                    .as_str()
                    .and_then(|s| s.parse::<f64>().ok())
                    .unwrap_or(0.0)
                    * 1e6
            };
            let (input, output) = (p("prompt"), p("completion"));
            if input < 0.0 || output < 0.0 {
                return None;
            }
            let reasoning = if params.contains(&"reasoning") {
                ", reasoning"
            } else {
                ""
            };
            Some(ModelInfo {
                label: format!(
                    "${} in / ${} out per M{reasoning}",
                    price(input),
                    price(output)
                ),
                id,
            })
        })
        .collect();
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn body_has_routing_and_merges_extra() {
        let c = AiConfig {
            openrouter_order: "google-vertex, amazon-bedrock".into(),
            openrouter_extra_json: r#"{"provider":{"max_price":{"completion":1}},"top_p":0.9}"#
                .into(),
            ..AiConfig::default()
        };
        let spec = PromptSpec {
            max_temperature: None,
            messages: json!([]),
            format: json!({"type": "object"}),
            num_predict: 100,
        };
        let b = body(&c, &spec, 0.3, Adaptation::default()).unwrap();
        assert_eq!(b["provider"]["zdr"], json!(true));
        assert_eq!(b["provider"]["data_collection"], json!("deny"));
        assert_eq!(b["provider"]["sort"], json!("price"));
        assert_eq!(
            b["provider"]["order"],
            json!(["google-vertex", "amazon-bedrock"])
        );
        assert_eq!(b["provider"]["max_price"]["completion"], json!(1));
        assert_eq!(b["top_p"], json!(0.9));
        assert_eq!(b["reasoning"]["effort"], json!("none"));
        assert_eq!(b["max_tokens"], json!(100));
    }

    #[test]
    fn adapts_to_mandatory_reasoning_and_missing_temperature() {
        let c = AiConfig::default();
        let spec = PromptSpec {
            max_temperature: None,
            messages: json!([]),
            format: json!({}),
            num_predict: 100,
        };
        let a = adapt_after_error(
            &c,
            400,
            "Reasoning is mandatory for this endpoint and cannot be disabled.",
            Adaptation::default(),
        )
        .unwrap();
        let b = body(&c, &spec, 0.5, a).unwrap();
        assert_eq!(b["reasoning"]["effort"], json!("minimal"));
        assert_eq!(b["max_tokens"], json!(2148));
        assert!(adapt_after_error(&c, 400, "Reasoning is mandatory", a).is_none());

        let a = adapt_after_error(
            &c,
            404,
            "No endpoints found that can handle the requested parameters.",
            a,
        )
        .unwrap();
        let b = body(&c, &spec, 0.5, a).unwrap();
        assert!(b.get("temperature").is_none());
        assert!(
            adapt_after_error(
                &c,
                404,
                "No endpoints found that can handle the requested parameters.",
                a
            )
            .is_none()
        );
    }

    #[test]
    fn bad_extra_json_is_an_error() {
        assert!(parse_extra_json("[1]").is_err());
        assert!(parse_extra_json("{").is_err());
        assert!(parse_extra_json("  ").is_ok());
    }
}
