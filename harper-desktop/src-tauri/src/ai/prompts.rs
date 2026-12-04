//! Prompts for Ollama's `/api/chat`, kept in step with `packages/obsidian-plugin/src/ai/prompts.ts`.

use serde_json::{Value, json};

use super::{FindingType, Tone};

/// What a rewrite should accomplish.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RewriteGoal {
    Fix { problem: String },
    Tone(Tone),
    Finding { kind: FindingType, reason: String },
}

impl RewriteGoal {
    pub fn key(&self) -> String {
        match self {
            Self::Fix { problem } => format!("fix:{problem}"),
            Self::Tone(t) => format!("tone:{}", t.name()),
            Self::Finding { kind, reason } => format!("finding:{}:{reason}", kind.key()),
        }
    }

    fn instruction(&self) -> String {
        match self {
            Self::Fix { problem } if is_long_sentence_problem(problem) => "The TEXT is one sentence that is too long. Split it into two or three shorter sentences at its natural breaks. Keep the author's own words: only change punctuation and add or adjust the few words each new sentence needs to stand on its own (such as \"It\" or \"This\"). Do not delete, summarize, or reword anything else, and keep every name, title, number, and quotation mark exactly as written.".to_string(),
            Self::Fix { problem } => format!(
                "A grammar checker flagged this problem: \"{problem}\". Edit the TEXT so the problem is gone, changing as few words as possible. If the problem is length, split or tighten it."
            ),
            Self::Tone(t) => format!(
                "Rewrite the TEXT so it sounds more {}, without changing what it says.",
                t.name()
            ),
            Self::Finding { kind, reason } => format!(
                "The TEXT has a {} problem: {reason}. Edit it to fix that, changing as few words as possible.",
                kind.label().to_lowercase()
            ),
        }
    }
}

/// Bumped whenever a prompt changes, so cached results from the old prompt are not reused.
pub const PROMPT_VERSION: u32 = 2;

/// True for Harper's "This sentence is N words long." readability flag.
pub fn is_long_sentence_problem(problem: &str) -> bool {
    let p = problem.to_lowercase();
    p.find("sentence is ").is_some_and(|i| {
        let rest = &p[i + "sentence is ".len()..];
        let digits = rest.chars().take_while(char::is_ascii_digit).count();
        digits > 0 && rest[digits..].starts_with(" words long")
    })
}

pub struct PromptSpec {
    /// Caps the configured sampling temperature (scans want steadier output).
    pub max_temperature: Option<f32>,
    pub messages: Value,
    pub format: Value,
    pub num_predict: u32,
}

const SYSTEM: &str = "You are a careful writing assistant inside a grammar checker. Keep the author's meaning, voice, and facts. Never invent information. Keep Markdown, links, names, numbers, and quoted material exactly as written. Do not use em dashes. Keep straight quotes straight. Reply with JSON only.";

fn system(style_note: &str) -> Value {
    let note = style_note.trim();
    let content = if note.is_empty() {
        SYSTEM.to_string()
    } else {
        format!("{SYSTEM} Author preference: {note}")
    };
    json!({ "role": "system", "content": content })
}

pub fn rewrite(
    target: &str,
    context: &str,
    goal: &RewriteGoal,
    count: usize,
    style_note: &str,
) -> PromptSpec {
    let context_block = if !context.trim().is_empty() && context.trim() != target.trim() {
        format!("Surrounding paragraph, for context only (do not rewrite it):\n{context}\n\n")
    } else {
        String::new()
    };
    let plural = if count == 1 { "" } else { "s" };
    PromptSpec {
        max_temperature: None,
        messages: json!([
            system(style_note),
            {
                "role": "user",
                "content": format!(
                    "{}\nGive {count} distinct rewrite{plural}, best first. Each one must be a drop-in replacement for the TEXT only, with no commentary.\n\n{context_block}TEXT:\n{target}",
                    goal.instruction()
                ),
            }
        ]),
        format: json!({
            "type": "object",
            "properties": {
                "rewrites": { "type": "array", "items": { "type": "string" }, "minItems": 1, "maxItems": count }
            },
            "required": ["rewrites"]
        }),
        num_predict: 120 + (target.chars().count() as u32 / 3 + 1) * count as u32,
    }
}

pub fn scan(paragraph: &str, types: &[FindingType], style_note: &str) -> PromptSpec {
    // Errors first, so when two flags cover the same words the correction wins.
    let mut types = types.to_vec();
    types.sort_by_key(|t| t.order());
    let descriptions: Vec<&str> = types.iter().map(|t| t.description()).collect();
    let keys: Vec<&str> = types.iter().map(|t| t.key()).collect();
    let content = [
        format!("Review the PARAGRAPH for these problem types only: {}.", descriptions.join("; ")),
        "The paragraph may come from an outline or notes. Never flag: outline labels (\"Topic sentence.\", \"Pivot.\", \"Circle back.\"), notes or instructions the author wrote to themself, citations and page numbers such as \"(p. 37)\" or \"Senior (1996)\", titles of works, link text, URLs, or short quotations from a film or source. Names of people, characters, and products are never errors.".to_string(),
        "Never delete or swap words that carry the author's argument or analysis (such as \"patriarchal\" or \"purgatory\"), never remove citations, and never change verb tense unless it is clearly inconsistent within the same sentence.".to_string(),
        "Flag at most 4 problems that a skilled editor would definitely change. Skip personal style, synonym swaps of equal strength, and spelling or punctuation a basic checker already catches. If the writing is fine, return an empty list.".to_string(),
        "List grammar problems first. For each problem: \"quote\" is the exact text copied from the paragraph character for character. Keep it short: for grammar and word_choice, only the words that change plus at most one word on each side; for the other types, the shortest clause that needs editing. \"fix\" is the corrected replacement for the quote, changing as few words as possible and keeping the meaning. \"type\" is the problem type. \"reason\" says specifically what is wrong, in under 12 words.".to_string(),
        String::new(),
        "PARAGRAPH:".to_string(),
        paragraph.to_string(),
    ]
    .join("\n");
    PromptSpec {
        max_temperature: Some(0.2),
        messages: json!([
            system(style_note),
            { "role": "user", "content": content }
        ]),
        format: json!({
            "type": "object",
            "properties": {
                "issues": {
                    "type": "array",
                    "maxItems": 4,
                    "items": {
                        "type": "object",
                        "properties": {
                            "quote": { "type": "string" },
                            "fix": { "type": "string" },
                            "type": { "type": "string", "enum": keys },
                            "reason": { "type": "string" }
                        },
                        "required": ["quote", "fix", "type", "reason"]
                    }
                }
            },
            "required": ["issues"]
        }),
        num_predict: 600,
    }
}

pub fn tone(text: &str, style_note: &str) -> PromptSpec {
    PromptSpec {
        max_temperature: None,
        messages: json!([
            system(style_note),
            {
                "role": "user",
                "content": format!(
                    "Describe how the TEXT sounds to a reader.\n\"tones\": up to 3 one-word tone labels, strongest first (for example confident, friendly, formal, casual, tentative, urgent, enthusiastic, critical).\n\"formality\": one of very casual, casual, neutral, formal, very formal.\n\"confidence\": one of tentative, neutral, confident.\n\"summary\": one sentence under 20 words about the overall impression.\n\nTEXT:\n{text}"
                ),
            }
        ]),
        format: json!({
            "type": "object",
            "properties": {
                "tones": { "type": "array", "items": { "type": "string" }, "maxItems": 3 },
                "formality": { "type": "string" },
                "confidence": { "type": "string" },
                "summary": { "type": "string" }
            },
            "required": ["tones", "formality", "confidence", "summary"]
        }),
        num_predict: 160,
    }
}
