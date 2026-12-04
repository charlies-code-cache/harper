//! Range helpers for choosing what the AI rewrites. All offsets are `char` indexes, like Harper spans.

const TERMINATORS: &[char] = &['.', '!', '?', '\u{2026}'];
const CLOSERS: &[char] = &['"', '\'', ')', ']', '\u{201d}', '\u{2019}', '*', '_'];

/// Abbreviations whose period never ends a sentence, even before a capitalized word
/// ("Brown v. Board", "Dr. Who", "e.g. The Beatles"). Lowercase, without the final period.
/// Keep in sync with `ABBREVIATIONS` in the Obsidian plugin's `ai/text.ts`.
const ABBREVIATIONS: &[&str] = &[
    "mr", "mrs", "ms", "mx", "dr", "prof", "gov", "sen", "gen", "lt", "col", "capt", "cmdr", "sgt",
    "maj", "adm", "pres", "mt", "messrs", "v", "vs", "cf", "e.g", "i.e", "viz", "fig", "figs",
    "vol", "vols", "p", "pp", "ch", "chap", "approx",
];

/// Abbreviations that often end a sentence too ("made in the U.S. The plant..."). Their period
/// only ends a sentence when a common sentence opener follows. Dotted acronyms (U.S.A., a.m.)
/// and single capital initials (John F. Kennedy) are handled the same way without being listed.
const TERMINAL_ABBREVIATIONS: &[&str] = &[
    "etc", "al", "jr", "sr", "st", "inc", "ltd", "co", "corp", "llc", "bros", "dept", "est", "ed",
    "eds", "trans", "rep", "rev", "hon", "govt", "misc", "ave", "blvd", "rd", "ph.d", "jan", "feb",
    "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
];

/// Words that usually open a sentence, so "U.S. The" splits while "U.S. Army" does not.
const SENTENCE_OPENERS: &[&str] = &[
    "the",
    "a",
    "an",
    "this",
    "that",
    "these",
    "those",
    "it",
    "its",
    "he",
    "she",
    "we",
    "they",
    "i",
    "you",
    "his",
    "her",
    "our",
    "their",
    "my",
    "your",
    "but",
    "and",
    "so",
    "yet",
    "or",
    "however",
    "in",
    "on",
    "at",
    "for",
    "as",
    "if",
    "when",
    "while",
    "after",
    "before",
    "there",
    "here",
    "then",
    "what",
    "why",
    "how",
    "who",
    "many",
    "most",
    "some",
    "all",
    "each",
    "both",
    "now",
    "also",
    "still",
    "thus",
    "therefore",
    "meanwhile",
    "although",
    "though",
    "because",
    "since",
    "today",
    "instead",
    "finally",
    "first",
    "next",
    "later",
];

/// True when the word at `i` is a common sentence opener (and not itself an initial like "A.").
fn is_opener(chars: &[char], i: usize) -> bool {
    let mut k = i;
    while k < chars.len() && chars[k].is_alphabetic() {
        k += 1;
    }
    if k == i || chars.get(k) == Some(&'.') {
        return false;
    }
    let word = chars[i..k].iter().collect::<String>().to_lowercase();
    SENTENCE_OPENERS.contains(&word.as_str())
}

/// True for a run of single letters joined by periods ("u.s", "u.s.a", "a.m"), without the last period.
fn is_dotted_acronym(token: &[char]) -> bool {
    token.len() >= 3
        && token.len() % 2 == 1
        && token.iter().enumerate().all(|(n, c)| {
            if n % 2 == 0 {
                c.is_alphabetic()
            } else {
                *c == '.'
            }
        })
}

/// True when the period at `i` closes an abbreviation, dotted acronym, or initial, given that the
/// next word starts at `next`.
fn is_abbreviation(chars: &[char], i: usize, next: usize) -> bool {
    if chars.get(i) != Some(&'.') {
        return false;
    }
    let mut k = i;
    while k > 0 && (chars[k - 1].is_alphabetic() || chars[k - 1] == '.') {
        k -= 1;
    }
    let token = &chars[k..i];
    let lower: String = token.iter().collect::<String>().to_lowercase();
    if lower.is_empty() || lower.ends_with('.') {
        return false;
    }
    if ABBREVIATIONS.contains(&lower.as_str()) {
        return true;
    }
    let terminal = TERMINAL_ABBREVIATIONS.contains(&lower.as_str())
        || is_dotted_acronym(token)
        || (token.len() == 1 && token[0].is_uppercase());
    terminal && !is_opener(chars, next)
}

/// True when the character at `i` can begin a sentence, so "pp. 34" or "e.g. this" do not split.
fn starts_sentence(chars: &[char], i: usize) -> bool {
    match chars.get(i) {
        None | Some('\n') => true,
        Some(c) => !(c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '('),
    }
}

/// True when the terminator at `i` ends a sentence: not part of "..." or "?!", an abbreviation, or a decimal.
fn ends_sentence(chars: &[char], i: usize) -> bool {
    if !chars.get(i).is_some_and(|c| TERMINATORS.contains(c)) {
        return false;
    }
    let len = chars.len();
    let mut j = i + 1;
    while j < len && CLOSERS.contains(&chars[j]) {
        j += 1;
    }
    if j >= len || chars[j] == '\n' {
        return true;
    }
    if !chars[j].is_whitespace() {
        return false;
    }
    while j < len && (chars[j] == ' ' || chars[j] == '\t') {
        j += 1;
    }
    if j >= len || chars[j] == '\n' {
        return true;
    }
    starts_sentence(chars, j) && !is_abbreviation(chars, i, j)
}

/// Finds the sentence containing `[start, end)`, bounded by sentence punctuation or line breaks.
pub fn sentence_around(chars: &[char], start: usize, end: usize) -> (usize, usize) {
    let len = chars.len();
    let mut from = start.min(len);
    while from > 0 {
        let prev = chars[from - 1];
        if prev == '\n' {
            break;
        }
        if prev.is_whitespace() && from >= 2 {
            let mut k = from as isize - 2;
            while k >= 0 && CLOSERS.contains(&chars[k as usize]) {
                k -= 1;
            }
            if k >= 0 && ends_sentence(chars, k as usize) {
                break;
            }
        }
        from -= 1;
    }
    // Skip list and quote markers.
    let mut i = from;
    while i < start && chars[i] == ' ' {
        i += 1;
    }
    if i < start {
        let marker_end = if matches!(chars[i], '-' | '*' | '+' | '>') {
            Some(i + 1)
        } else {
            let mut j = i;
            while j < start && chars[j].is_ascii_digit() {
                j += 1;
            }
            (j > i && j < start && matches!(chars[j], '.' | ')')).then_some(j + 1)
        };
        if let Some(m) = marker_end
            && m < start
            && chars[m] == ' '
        {
            from = m + 1;
        }
    }
    while from < start && chars[from].is_whitespace() {
        from += 1;
    }

    let mut to = end.max(from).min(len);
    // A range that already ends its sentence ("...connection.") must not run on into the next one.
    while to > from && chars[to - 1].is_whitespace() {
        to -= 1;
    }
    let mut last = to as isize - 1;
    while last > from as isize && CLOSERS.contains(&chars[last as usize]) {
        last -= 1;
    }
    let closed = last >= from as isize && ends_sentence(chars, last as usize);
    while !closed && to < len {
        let ch = chars[to];
        if ch == '\n' {
            break;
        }
        to += 1;
        if ends_sentence(chars, to - 1) {
            while to < len && CLOSERS.contains(&chars[to]) {
                to += 1;
            }
            break;
        }
    }
    while to > from && chars[to - 1].is_whitespace() {
        to -= 1;
    }
    (from, to)
}

/// The line (paragraph in most editors) containing `pos`.
pub fn line_around(chars: &[char], pos: usize) -> (usize, usize) {
    let pos = pos.min(chars.len());
    let from = chars[..pos]
        .iter()
        .rposition(|c| *c == '\n')
        .map_or(0, |i| i + 1);
    let to = chars[pos..]
        .iter()
        .position(|c| *c == '\n')
        .map_or(chars.len(), |i| pos + i);
    (from, to)
}

/// A paragraph worth sending to the AI scan.
pub struct Paragraph {
    pub start: usize,
    pub text: String,
}

/// Prose paragraphs: skips code fences, headings, tables, and short lines.
pub fn prose_paragraphs(chars: &[char]) -> Vec<Paragraph> {
    let mut out = Vec::new();
    let mut in_code = false;
    let mut start = 0;
    for line in chars.split(|c| *c == '\n') {
        let line_start = start;
        start += line.len() + 1;
        let text: String = line.iter().collect();
        let trimmed = text.trim();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_code = !in_code;
            continue;
        }
        if in_code || trimmed.starts_with(['#', '|', '<']) {
            continue;
        }
        let words = trimmed
            .split_whitespace()
            .filter(|w| w.chars().any(|c| c.is_alphabetic()))
            .count();
        if words < 8 || line.len() > 2000 {
            continue;
        }
        out.push(Paragraph {
            start: line_start,
            text,
        });
    }
    out
}

/// Finds `quote` in `haystack` (char offsets), falling back to a case-insensitive match.
pub fn locate(haystack: &str, quote: &str) -> Option<(usize, usize)> {
    let q = quote
        .trim()
        .trim_matches(|c| c == '"' || c == '\u{201c}' || c == '\u{201d}');
    if q.chars().count() < 3 {
        return None;
    }
    let to_chars = |byte: usize, s: &str| s[..byte].chars().count();
    if let Some(b) = haystack.find(q) {
        let s = to_chars(b, haystack);
        return Some((s, s + q.chars().count()));
    }
    let lower_h = haystack.to_lowercase();
    let lower_q = q.to_lowercase();
    if lower_h.len() == haystack.len()
        && let Some(b) = lower_h.find(&lower_q)
    {
        let s = to_chars(b, &lower_h);
        return Some((s, s + lower_q.chars().count()));
    }
    None
}

/// FNV-1a hash, used for cache keys and ignore ids.
pub fn hash(s: &str) -> String {
    let mut h: u32 = 0x811c9dc5;
    for b in s.encode_utf16() {
        h ^= b as u32;
        h = h.wrapping_mul(0x01000193);
    }
    format!("{h:x}")
}

/// Keeps the author's straight or curly quotes so rewrites do not show fake punctuation edits.
pub fn match_quote_style(original: &str, rewrite: &str) -> String {
    let mut out = rewrite.to_string();
    if !original.contains(['\u{2018}', '\u{2019}']) {
        out = out.replace(['\u{2018}', '\u{2019}'], "'");
    }
    if !original.contains(['\u{201c}', '\u{201d}']) {
        out = out.replace(['\u{201c}', '\u{201d}'], "\"");
    }
    if !original.contains('\u{2014}') {
        out = out.replace(" \u{2014} ", ", ").replace('\u{2014}', ", ");
    }
    out
}

/// Trims wrapping quotes, drops rewrites identical to the original, and dedupes.
pub fn clean_rewrites(original: &str, rewrites: &[String], count: usize) -> Vec<String> {
    let original = original.trim();
    let mut out: Vec<String> = Vec::new();
    for r in rewrites {
        let mut s = r.trim().to_string();
        let quoted = |s: &str| {
            (s.starts_with('"') || s.starts_with('\u{201c}'))
                && (s.ends_with('"') || s.ends_with('\u{201d}'))
        };
        if s.chars().count() >= 2 && quoted(&s) && !quoted(original) {
            let inner: Vec<char> = s.chars().collect();
            s = inner[1..inner.len() - 1]
                .iter()
                .collect::<String>()
                .trim()
                .to_string();
        }
        s = match_quote_style(original, &s);
        if s.is_empty() || s == original || out.contains(&s) {
            continue;
        }
        out.push(s);
        if out.len() >= count {
            break;
        }
    }
    out
}

/// Char ranges of text a scan must not edit: wiki links, Markdown link targets, URLs, and
/// citations such as "(p. 37)" or "(Green, 2019, p. 34)".
fn shielded_ranges(chars: &[char]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let n = chars.len();
    let find = |from: usize, pat: &[char]| -> Option<usize> {
        (from..n.saturating_sub(pat.len() - 1)).find(|&k| chars[k..].starts_with(pat))
    };
    let mut i = 0;
    while i < n {
        if chars[i..].starts_with(&['[', '['])
            && let Some(j) = find(i + 2, &[']', ']'])
        {
            out.push((i, j + 2));
            i = j + 2;
            continue;
        }
        if chars[i..].starts_with(&[']', '('])
            && let Some(j) = find(i + 2, &[')'])
        {
            out.push((i, j + 1));
            i = j + 1;
            continue;
        }
        if chars[i..].starts_with(&['h', 't', 't', 'p']) {
            let mut j = i;
            while j < n && !chars[j].is_whitespace() {
                j += 1;
            }
            out.push((i, j));
            i = j;
            continue;
        }
        if chars[i] == '('
            && let Some(j) = find(i + 1, &[')'])
        {
            let inner: String = chars[i + 1..j].iter().collect();
            if is_citation(&inner) {
                out.push((i, j + 1));
            }
        }
        i += 1;
    }
    out
}

fn is_citation(inner: &str) -> bool {
    let has_year = inner
        .as_bytes()
        .windows(4)
        .any(|w| w.iter().all(u8::is_ascii_digit));
    let t = inner.trim_start();
    has_year || t.starts_with("p. ") || t.starts_with("pp. ")
}

/// True when a scan flagged something that is not prose to edit: an outline label at the start
/// of a list item ("Topic sentence.", "Circle back."), or text inside a link, URL, or citation.
pub fn is_noise_span(paragraph: &str, start: usize, end: usize) -> bool {
    let chars: Vec<char> = paragraph.chars().collect();
    let end = end.min(chars.len());
    let quote: String = chars[start.min(end)..end].iter().collect();
    let quote = quote.trim();
    let before: String = chars[..start.min(end)].iter().collect();
    let b = before.trim();
    let b = b.strip_suffix("**").unwrap_or(b).trim();
    let at_item_start = b.is_empty()
        || matches!(b, "-" | "*" | "+")
        || (b.len() > 1
            && (b.ends_with('.') || b.ends_with(')'))
            && b[..b.len() - 1].chars().all(|c| c.is_ascii_digit()));
    let words = quote.split_whitespace().count();
    if at_item_start && words <= 5 {
        let q = quote.strip_suffix("**").unwrap_or(quote);
        if (q.ends_with('.') || q.ends_with(':')) && !q[..q.len() - 1].contains(['.', ':']) {
            return true;
        }
        let after: String = chars[end..].iter().collect();
        let after = after.strip_prefix("**").unwrap_or(&after);
        if words <= 4 && (after.starts_with('.') || after.starts_with(':')) {
            return true;
        }
    }
    shielded_ranges(&chars)
        .into_iter()
        .any(|(s, e)| start >= s && end <= e)
}

/// Capitalized words (names, titles) that `after` drops from `before`. Words that open a sentence
/// are not counted.
pub fn dropped_names(before: &str, after: &str) -> Vec<String> {
    let words = |s: &str| -> Vec<(usize, String)> {
        let chars: Vec<char> = s.chars().collect();
        let mut out = Vec::new();
        let mut i = 0;
        while i < chars.len() {
            if chars[i].is_alphanumeric() {
                let st = i;
                while i < chars.len() && chars[i].is_alphanumeric() {
                    i += 1;
                }
                out.push((st, chars[st..i].iter().collect()));
            } else {
                i += 1;
            }
        }
        out
    };
    let kept: std::collections::HashSet<String> = words(after)
        .into_iter()
        .map(|(_, w)| w.to_lowercase())
        .collect();
    let chars: Vec<char> = before.chars().collect();
    words(before)
        .into_iter()
        .filter(|(st, w)| {
            if !w.chars().next().is_some_and(char::is_uppercase) || w.chars().count() < 2 {
                return false;
            }
            let mut k = *st;
            while k > 0 && chars[k - 1].is_whitespace() {
                k -= 1;
            }
            // Sentence starts (or the very first word) are capitalized anyway.
            if k == 0
                || k == *st
                || matches!(chars[k - 1], '.' | '!' | '?' | ':' | '"' | '\u{201c}')
            {
                return false;
            }
            !kept.contains(&w.to_lowercase())
        })
        .map(|(_, w)| w)
        .collect()
}

/// True when `after` drops a citation ("(p. 37)", "(Green, 2019)") or a short quoted phrase that
/// `before` contains.
pub fn drops_protected_text(before: &str, after: &str) -> bool {
    let chars: Vec<char> = before.chars().collect();
    let mut protected: Vec<String> = Vec::new();
    for (open, close) in [('(', ')'), ('"', '"'), ('\u{201c}', '\u{201d}')] {
        let mut i = 0;
        while i < chars.len() {
            if chars[i] == open
                && let Some(j) = (i + 1..chars.len()).find(|&j| chars[j] == close)
            {
                let inner: String = chars[i + 1..j].iter().collect();
                if open == '(' {
                    if is_citation(&inner) {
                        protected.push(format!("({inner})"));
                    }
                } else if (1..=60).contains(&inner.chars().count()) {
                    protected.push(inner);
                }
                i = j + 1;
                continue;
            }
            i += 1;
        }
    }
    protected.iter().any(|p| !after.contains(p.as_str()))
}

/// True when `text` ends a sentence: its last visible character (past closing quotes, brackets, and
/// emphasis) is `.`, `!`, `?`, `…`, or `:`, and a final period does not close "Dr." or "e.g.".
/// Used to tell a paragraph the author is still writing from one they finished.
/// Mirrors `isFinishedSentence` in the Obsidian plugin's `ai/text.ts`.
pub fn is_finished_sentence(text: &str) -> bool {
    let chars: Vec<char> = text.trim_end().chars().collect();
    let mut i = chars.len();
    while i > 0 && CLOSERS.contains(&chars[i - 1]) {
        i -= 1;
    }
    let Some(&last) = i.checked_sub(1).map(|j| &chars[j]) else {
        return false;
    };
    if !TERMINATORS.contains(&last) && last != ':' {
        return false;
    }
    if last != '.' {
        return true;
    }
    let mut k = i - 1;
    while k > 0 && (chars[k - 1].is_alphabetic() || chars[k - 1] == '.') {
        k -= 1;
    }
    let token: String = chars[k..i - 1].iter().collect::<String>().to_lowercase();
    !ABBREVIATIONS.contains(&token.as_str())
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '\'' | '\u{2019}' | '-')
}

/// The word being typed at `pos`: the run of word characters around it, but only when the
/// character just before `pos` belongs to it (a caret after a space or period is between words).
pub fn word_at(chars: &[char], pos: usize) -> Option<(usize, usize)> {
    if pos == 0 || pos > chars.len() || !is_word_char(chars[pos - 1]) {
        return None;
    }
    let mut start = pos;
    while start > 0 && is_word_char(chars[start - 1]) {
        start -= 1;
    }
    let mut end = pos;
    while end < chars.len() && is_word_char(chars[end]) {
        end += 1;
    }
    Some((start, end))
}

/// Where an edit that turned `before` into `after` left the caret: the end of the changed
/// stretch in `after`. `None` when the change is too big to be typing (a paste, or a switch to
/// another document).
pub fn edit_point(before: &[char], after: &[char]) -> Option<usize> {
    let prefix = before.iter().zip(after).take_while(|(a, b)| a == b).count();
    let room = before.len().min(after.len()) - prefix;
    let suffix = before
        .iter()
        .rev()
        .zip(after.iter().rev())
        .take(room)
        .take_while(|(a, b)| a == b)
        .count();
    let inserted = after.len() - prefix - suffix;
    let removed = before.len() - prefix - suffix;
    if inserted.max(removed) > 100 {
        return None;
    }
    Some(after.len() - suffix)
}

/// How long after the last change the word at the edit point still counts as being typed.
pub const TYPING_PAUSE: std::time::Duration = std::time::Duration::from_secs(3);

/// Follows the focused text between lint passes to guess where the author is typing, since the
/// accessibility text has no caret position.
#[derive(Default)]
pub struct TypingTracker {
    last: Vec<char>,
    changed: Option<std::time::Instant>,
    point: Option<usize>,
}

impl TypingTracker {
    /// Records the current text; a change moves the edit point and restarts the typing clock.
    pub fn observe(&mut self, chars: &[char]) {
        if self.last == chars {
            return;
        }
        self.point = if self.last.is_empty() {
            None
        } else {
            edit_point(&self.last, chars)
        };
        self.changed = Some(std::time::Instant::now());
        self.last = chars.to_vec();
    }

    /// Where the author last typed, if the latest change looked like typing.
    pub fn edit_point(&self) -> Option<usize> {
        self.point
    }

    /// The word still being typed, if a keystroke landed in it within `TYPING_PAUSE`.
    pub fn typing_word(&self) -> Option<(usize, usize)> {
        if self.changed?.elapsed() >= TYPING_PAUSE {
            return None;
        }
        word_at(&self.last, self.point?)
    }

    /// Time left until the word being typed stops counting as in progress.
    pub fn typing_left(&self) -> Option<std::time::Duration> {
        self.typing_word()?;
        Some(TYPING_PAUSE.saturating_sub(self.changed?.elapsed()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finished_sentences() {
        assert!(is_finished_sentence("I went to the store."));
        assert!(is_finished_sentence("Did it work?\"  "));
        assert!(is_finished_sentence("Here is the list:"));
        assert!(is_finished_sentence("It was **really good.**"));
        assert!(!is_finished_sentence("I went to the sto"));
        assert!(!is_finished_sentence("I talked to Dr."));
        assert!(!is_finished_sentence("store, and"));
        assert!(!is_finished_sentence(""));
    }

    #[test]
    fn word_being_typed() {
        let t: Vec<char> = "I don't knw what".chars().collect();
        assert_eq!(word_at(&t, 11), Some((8, 11)));
        assert_eq!(word_at(&t, 10), Some((8, 11)));
        assert_eq!(word_at(&t, 7), Some((2, 7)));
        assert_eq!(word_at(&t, 12), None);
        assert_eq!(word_at(&t, 0), None);
    }

    #[test]
    fn edit_points() {
        let c = |s: &str| s.chars().collect::<Vec<char>>();
        assert_eq!(edit_point(&c("I wen"), &c("I went")), Some(6));
        assert_eq!(edit_point(&c("I went home."), &c("I wentt home.")), Some(7));
        assert_eq!(edit_point(&c("abc"), &c("ab")), Some(2));
        let big = "x".repeat(300);
        assert_eq!(edit_point(&c("short"), &c(&big)), None);
        let mut tracker = TypingTracker::default();
        tracker.observe(&c("Hello wor"));
        assert_eq!(tracker.typing_word(), None);
        tracker.observe(&c("Hello worl"));
        assert_eq!(tracker.typing_word(), Some((6, 10)));
        tracker.observe(&c("Hello world "));
        assert_eq!(tracker.typing_word(), None);
    }

    #[test]
    fn abbreviations_do_not_split_sentences() {
        let chars: Vec<char> = "First one. It explains why Brown v. Board reached it. Next."
            .chars()
            .collect();
        let (s, e) = sentence_around(&chars, 40, 47);
        assert_eq!(
            chars[s..e].iter().collect::<String>(),
            "It explains why Brown v. Board reached it."
        );
    }

    fn sentence(text: &str, needle: &str) -> String {
        let chars: Vec<char> = text.chars().collect();
        let byte = text.find(needle).unwrap();
        let start = text[..byte].chars().count();
        let (a, b) = sentence_around(&chars, start, start + needle.chars().count());
        chars[a..b].iter().collect()
    }

    /// (name, text, needle, expected sentence). Mirrors `SENTENCE_CASES` in the plugin's `ai/text.test.ts`.
    const SENTENCE_CASES: &[(&str, &str, &str, &str)] = &[
        (
            "Brown v. Board",
            "First one. It explains why Brown v. Board reached it. Next.",
            "explains",
            "It explains why Brown v. Board reached it.",
        ),
        (
            "titles",
            "Hi. Then Dr. Who met Mrs. Lee and Prof. Ng today. Bye.",
            "met",
            "Then Dr. Who met Mrs. Lee and Prof. Ng today.",
        ),
        (
            "military and political titles",
            "Ok. Gen. Patton, Lt. Dan, Sen. Warren, Gov. Newsom, and Rep. Lee spoke. Done.",
            "spoke",
            "Gen. Patton, Lt. Dan, Sen. Warren, Gov. Newsom, and Rep. Lee spoke.",
        ),
        (
            "e.g. before a capital",
            "Ok. Bands, e.g. The Beatles, sold well. Done.",
            "sold",
            "Bands, e.g. The Beatles, sold well.",
        ),
        (
            "months",
            "Ok. It shipped Jan. 5 and again on Feb. 12 this year. Done.",
            "shipped",
            "It shipped Jan. 5 and again on Feb. 12 this year.",
        ),
        (
            "company suffixes",
            "Ok. Acme Inc. Holdings and Foo Ltd. Group merged with Bar Co. Partners. Done.",
            "merged",
            "Acme Inc. Holdings and Foo Ltd. Group merged with Bar Co. Partners.",
        ),
        (
            "company suffix ending a sentence",
            "She works at Acme Inc. The pay is good.",
            "pay",
            "The pay is good.",
        ),
        (
            "citation abbreviations",
            "Ok. See ch. 4, pp. 10-12, and Smith (ed.) at approx. 30 sites in the dept. Office. Done.",
            "See",
            "See ch. 4, pp. 10-12, and Smith (ed.) at approx. 30 sites in the dept. Office.",
        ),
        (
            "Ph.D.",
            "Ok. She earned a Ph.D. Degree in physics. Done.",
            "earned",
            "She earned a Ph.D. Degree in physics.",
        ),
        (
            "a.m. and p.m.",
            "Ok. Doors open at 9 a.m. Pacific and close at 5 p.m. Eastern. Done.",
            "Doors",
            "Doors open at 9 a.m. Pacific and close at 5 p.m. Eastern.",
        ),
        (
            "p.m. ending a sentence",
            "We met at 5 p.m. The talk ran long.",
            "talk",
            "The talk ran long.",
        ),
        (
            "U.S. and U.K.",
            "Ok. The U.S. Army and the U.K. Parliament agreed. Done.",
            "Army",
            "The U.S. Army and the U.K. Parliament agreed.",
        ),
        (
            "U.S. ending a sentence",
            "It was built in the U.S. The plant closed later.",
            "plant",
            "The plant closed later.",
        ),
        (
            "U.S. ending a sentence, looking back",
            "It was built in the U.S. The plant closed later.",
            "built",
            "It was built in the U.S.",
        ),
        (
            "long dotted acronyms",
            "Ok. The U.S.A. Team and N.A.S.A. Engineers won. Done.",
            "won",
            "The U.S.A. Team and N.A.S.A. Engineers won.",
        ),
        (
            "middle initial",
            "Ok. John F. Kennedy spoke here. Done.",
            "spoke",
            "John F. Kennedy spoke here.",
        ),
        (
            "several initials",
            "Ok. J. R. R. Tolkien wrote it. Done.",
            "wrote",
            "J. R. R. Tolkien wrote it.",
        ),
        (
            "initial A is not the article",
            "Ok. J. A. Smith wrote it. Done.",
            "wrote",
            "J. A. Smith wrote it.",
        ),
        (
            "initial ending a sentence",
            "He signed as Malcolm X. He left soon after.",
            "left",
            "He left soon after.",
        ),
        (
            "numbered refs",
            "Ok. See No. 5, Fig. 3, and Vol. 2 for details. Done.",
            "details",
            "See No. 5, Fig. 3, and Vol. 2 for details.",
        ),
        (
            "no is still a word",
            "I said no. The answer stands.",
            "answer",
            "The answer stands.",
        ),
        (
            "decimals and versions",
            "Ok. Pi is 3.14 and v2.0 shipped in 2.5 days. Done.",
            "shipped",
            "Pi is 3.14 and v2.0 shipped in 2.5 days.",
        ),
        (
            "version at sentence end",
            "Upgrade to v2.0. It is faster.",
            "faster",
            "It is faster.",
        ),
        (
            "ellipsis before lowercase",
            "Ok. I waited... and then he came. Done.",
            "waited",
            "I waited... and then he came.",
        ),
        (
            "unicode ellipsis before lowercase",
            "Ok. I waited\u{2026} and then he came. Done.",
            "came",
            "I waited\u{2026} and then he came.",
        ),
        (
            "ellipsis before a capital still splits",
            "I waited... Then he came.",
            "came",
            "Then he came.",
        ),
        (
            "unicode ellipsis before a capital splits",
            "I waited\u{2026} Then he came.",
            "came",
            "Then he came.",
        ),
        (
            "etc. ending a sentence",
            "We sold apples, pears, etc. The rest spoiled.",
            "rest",
            "The rest spoiled.",
        ),
        (
            "et al. mid-sentence",
            "Ok. Smith et al. (2020) found it. Done.",
            "found",
            "Smith et al. (2020) found it.",
        ),
        (
            "street vs saint",
            "Ok. St. Louis is on Main St. The river is near.",
            "Louis",
            "St. Louis is on Main St.",
        ),
        (
            "question and exclamation",
            "Really?! Yes. Fine.",
            "Yes",
            "Yes.",
        ),
    ];

    #[test]
    fn sentence_boundaries_survive_abbreviations() {
        for (name, text, needle, expected) in SENTENCE_CASES {
            assert_eq!(sentence(text, needle), *expected, "case: {name}");
        }
    }

    #[test]
    fn finds_middle_sentence() {
        assert_eq!(
            sentence("One here. Two is long. Three.", "is"),
            "Two is long."
        );
    }

    #[test]
    fn keeps_page_abbreviations_inside() {
        assert_eq!(
            sentence("- She defends it (pp. 34-35). Next one.", "defends"),
            "She defends it (pp. 34-35)."
        );
    }

    #[test]
    fn stops_at_line_breaks() {
        assert_eq!(sentence("Title\nBody text here", "Body"), "Body text here");
    }

    #[test]
    fn locate_is_char_based() {
        assert_eq!(locate("caf\u{e9} is nice", "is nice"), Some((5, 12)));
    }

    #[test]
    fn clean_rewrites_dedupes() {
        let r = clean_rewrites(
            "a b",
            &["\"x y\"".into(), "a b".into(), "x y".into(), "z".into()],
            3,
        );
        assert_eq!(r, vec!["x y".to_string(), "z".to_string()]);
    }

    #[test]
    fn sentence_stops_at_range_that_ends_its_sentence() {
        let text = "It helps (2017)\" us understand connection. The original film takes place in 2019. Next.";
        let chars: Vec<char> = text.chars().collect();
        let end = text.find("connection.").unwrap() + "connection.".len();
        let (s, e) = sentence_around(&chars, 0, end);
        let got: String = chars[s..e].iter().collect();
        assert_eq!(got, "It helps (2017)\" us understand connection.");
    }

    fn noise(paragraph: &str, quote: &str) -> bool {
        let b = paragraph.find(quote).unwrap();
        let s = paragraph[..b].chars().count();
        is_noise_span(paragraph, s, s + quote.chars().count())
    }

    #[test]
    fn noise_spans_are_labels_links_and_citations() {
        assert!(noise(
            "- Circle back. Their bond matters because no one assigned it.",
            "Circle back."
        ));
        assert!(noise(
            "- Apply Senior. Senior reads the scene as tender.",
            "Apply Senior"
        ));
        assert!(noise(
            "- See [[Readwise/Articles/The Replicant|The Replicant]] for more.",
            "The Replicant"
        ));
        assert!(noise(
            "She exists at the whims of technology (p. 37).",
            "(p. 37)"
        ));
        assert!(!noise(
            "- Circle back. Their bond matters because no one assigned it.",
            "Their bond matters"
        ));
    }

    #[test]
    fn protected_text_and_names() {
        assert!(drops_protected_text(
            "regardless of how they were made (pp. 6\u{2013}7)",
            "regardless of how they were made"
        ));
        assert!(drops_protected_text(
            "in the \"far off future\" of 2019",
            "in the future of 2019"
        ));
        assert!(!drops_protected_text("loosing his Joi", "losing his Joi"));
        assert_eq!(
            dropped_names("in Ridley Scott's *Blade Runner*", "in *Blade Runner*"),
            vec!["Ridley", "Scott"]
        );
        assert!(
            dropped_names("and the broader. The original", "and the broader. Original").is_empty()
        );
    }
}
