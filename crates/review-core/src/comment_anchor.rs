//! Relocate persisted comment anchors using the original UTF-16 semantics.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Range {
    pub from: usize,
    pub to: usize,
}

pub struct StoredAnchor<'a> {
    pub quote: &'a str,
    pub before: &'a str,
    pub after: &'a str,
    pub from: usize,
    pub to: usize,
    pub version: i64,
}

fn occurrences(text: &[u16], needle: &[u16]) -> Vec<usize> {
    if needle.is_empty() {
        return (0..=text.len()).collect();
    }
    text.windows(needle.len())
        .enumerate()
        .filter_map(|(at, window)| (window == needle).then_some(at))
        .collect()
}

fn locate_quote(text: &[u16], quote: &[u16], before: &[u16], after: &[u16]) -> Option<Range> {
    let mut found: Vec<(Range, usize)> = occurrences(text, quote)
        .into_iter()
        .map(|at| {
            let left = &text[at.saturating_sub(before.len())..at];
            let end = at + quote.len();
            let right = &text[end..end.saturating_add(after.len()).min(text.len())];
            let mut score = 0;
            if !before.is_empty()
                && (left == before || left.ends_with(before) || before.ends_with(left))
            {
                score += 1;
            }
            if !after.is_empty()
                && (right == after || right.starts_with(after) || after.starts_with(right))
            {
                score += 1;
            }
            (Range { from: at, to: end }, score)
        })
        .collect();
    if found.len() == 1 {
        return Some(found[0].0);
    }
    found.sort_by_key(|item| std::cmp::Reverse(item.1));
    if found.len() > 1 && found[0].1 > found[1].1 {
        Some(found[0].0)
    } else {
        None
    }
}
fn lengths(value: &[u16]) -> Vec<usize> {
    let mut out = Vec::new();
    for length in [value.len(), 24, 16, 8] {
        if length >= 4 && length <= value.len() && !out.contains(&length) {
            out.push(length);
        }
    }
    out
}
fn locate_context(text: &[u16], before: &[u16], after: &[u16], old: usize) -> Option<Range> {
    if before.is_empty() && after.is_empty() {
        return None;
    }
    let mut left = Vec::new();
    let mut right = Vec::new();
    for len in lengths(before) {
        for at in occurrences(text, &before[before.len() - len..]) {
            left.push((at + len, len));
        }
    }
    for len in lengths(after) {
        for at in occurrences(text, &after[..len]) {
            right.push((at, len));
        }
    }
    if before.is_empty() {
        left.push((0, 0));
    }
    if after.is_empty() {
        right.push((text.len(), 0));
    }
    let mut candidates = Vec::new();
    for &(from, a) in &left {
        for &(to, b) in &right {
            if from < to {
                candidates.push((Range { from, to }, a + b, from.abs_diff(old)));
            }
        }
    }
    candidates.sort_by(|a, b| b.1.cmp(&a.1).then(a.2.cmp(&b.2)));
    if candidates.is_empty()
        || (candidates.len() > 1
            && candidates[0].1 == candidates[1].1
            && candidates[0].2 == candidates[1].2)
    {
        None
    } else {
        Some(candidates[0].0)
    }
}
pub fn resolve(text: &str, anchor: &StoredAnchor<'_>, current: i64) -> Option<Range> {
    let text: Vec<u16> = text.encode_utf16().collect();
    let quote: Vec<u16> = anchor.quote.encode_utf16().collect();
    let before: Vec<u16> = anchor.before.encode_utf16().collect();
    let after: Vec<u16> = anchor.after.encode_utf16().collect();
    if anchor.version == current
        && anchor.from <= anchor.to
        && anchor.to <= text.len()
        && text[anchor.from..anchor.to] == quote
    {
        return Some(Range {
            from: anchor.from,
            to: anchor.to,
        });
    }
    locate_quote(&text, &quote, &before, &after)
        .or_else(|| locate_context(&text, &before, &after, anchor.from))
}
