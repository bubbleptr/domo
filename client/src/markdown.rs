//! Markdown rendered plainly: `**bold**` and `` `code` `` become styled byte ranges with their markers removed;
//! everything else stays as written.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Style {
    Bold,
    Code,
}

/// The text without markers, and the byte ranges of `text` each style covers.
pub fn inline(src: &str) -> (String, Vec<(usize, usize, Style)>) {
    let mut out = String::with_capacity(src.len());
    let mut spans = Vec::new();
    let mut rest = src;
    while !rest.is_empty() {
        let next = [("**", Style::Bold), ("`", Style::Code)]
            .into_iter()
            .filter_map(|(marker, style)| {
                let open = rest.find(marker)?;
                let close = rest[open + marker.len()..].find(marker)? + open + marker.len();
                (close > open + marker.len()).then_some((open, close, marker.len(), style))
            })
            .min_by_key(|(open, ..)| *open);
        let Some((open, close, len, style)) = next else {
            out.push_str(rest);
            break;
        };
        out.push_str(&rest[..open]);
        let start = out.len();
        out.push_str(&rest[open + len..close]);
        spans.push((start, out.len(), style));
        rest = &rest[close + len..];
    }
    (out, spans)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bold_and_code_lose_their_markers_and_keep_their_ranges() {
        let (text, spans) = inline("**Add feature file** is verified; run `bun test` now");
        assert_eq!(text, "Add feature file is verified; run bun test now");
        let styled: Vec<(&str, Style)> = spans.iter().map(|&(a, b, s)| (&text[a..b], s)).collect();
        assert_eq!(styled, [("Add feature file", Style::Bold), ("bun test", Style::Code)]);
    }

    #[test]
    fn unmatched_markers_stay_as_written() {
        let (text, spans) = inline("a lone ` tick and 2 ** 3");
        assert_eq!(text, "a lone ` tick and 2 ** 3");
        assert!(spans.is_empty());
    }
}
