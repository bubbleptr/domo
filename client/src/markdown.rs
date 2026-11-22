//! Where a link in a message leads. Messages are written by models, so a link only opens a web page (the system's
//! browser, through `Tx::open_url`) or reveals an existing local file in Finder; it never runs anything.

use std::ops::Range;
use std::path::PathBuf;

/// Byte ranges for Rune's inline links. The original notice, including punctuation and newlines,
/// stays in one text element so a selection can cross any number of links.
pub(crate) fn split_links(body: &str) -> Vec<Range<usize>> {
    let mut links = Vec::new();
    let mut cursor = 0;
    while let Some(offset) = body[cursor..].find("http") {
        let start = cursor + offset;
        cursor = start + "http".len();
        let Some(tail) = body[cursor..].strip_prefix("://").or_else(|| body[cursor..].strip_prefix("s://")) else {
            continue;
        };
        if body[..start].ends_with(|c: char| c.is_ascii_alphanumeric() || c == '_') {
            continue;
        }
        let end = tail.find(|c: char| c.is_whitespace() || r#""'`<>，。；：！？、（）【】《》“”‘’"#.contains(c)).unwrap_or(tail.len());
        let address = trim_notice_url(&tail[..end]);
        let address_start = body.len() - tail.len();
        if !address.is_empty() {
            links.push(start..address_start + address.len());
        }
        cursor = address_start + end;
    }
    links
}

/// Punctuation inside the address counts again as soon as another URL character follows it.
fn trim_notice_url(address: &str) -> &str {
    let mut parens = 0isize;
    let mut brackets = 0isize;
    let mut end = 0;
    for (offset, c) in address.char_indices() {
        match c {
            '(' => parens += 1,
            ')' => parens -= 1,
            '[' => brackets += 1,
            ']' => brackets -= 1,
            _ => {}
        }
        let trailing = match c {
            ')' => parens < 0,
            ']' => brackets < 0,
            '.' | ',' | ';' | ':' | '!' | '?' | '…' | '}' => true,
            _ => false,
        };
        if !trailing {
            end = offset + c.len_utf8();
        }
    }
    &address[..end]
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LinkTarget {
    /// `http:`, `https:` or `mailto:`.
    Web(String),
    /// An absolute local path (`/…`, `~/…` or `file://…`), to reveal.
    File(PathBuf),
    /// Anything else: a relative path (to which repo?), another scheme. Pressing it does nothing.
    Inert,
}

/// What pressing `url` does; `home` expands a leading `~/`.
pub fn link_target(url: &str, home: Option<&str>) -> LinkTarget {
    let url = url.trim();
    let scheme = url.split_once(':').map(|(s, _)| s.to_ascii_lowercase());
    if matches!(scheme.as_deref(), Some("http" | "https" | "mailto")) {
        return LinkTarget::Web(url.to_owned());
    }
    let path = if let Some(rest) = url.strip_prefix("file://") {
        // Only `file:///…`: a host (`file://server/…`) is someone else's machine.
        if !rest.starts_with('/') {
            return LinkTarget::Inert;
        }
        rest.to_owned()
    } else if let Some(rest) = url.strip_prefix("~/") {
        let Some(home) = home else { return LinkTarget::Inert };
        format!("{}/{rest}", home.trim_end_matches('/'))
    } else if url.starts_with('/') {
        url.to_owned()
    } else {
        return LinkTarget::Inert;
    };
    // Decoded before the check below, so an escaped `..` can't climb either.
    let path = PathBuf::from(percent_decode(&path));
    if path.components().any(|c| c == std::path::Component::ParentDir) {
        return LinkTarget::Inert;
    }
    LinkTarget::File(path)
}

/// `%XX` escapes to their bytes; a malformed escape stays as written.
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = |b: u8| (b as char).to_digit(16);
        match (bytes[i], bytes.get(i + 1).copied().and_then(hex), bytes.get(i + 2).copied().and_then(hex)) {
            (b'%', Some(h), Some(l)) => {
                out.push((h * 16 + l) as u8);
                i += 3;
            }
            (b, ..) => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(p: &str) -> LinkTarget {
        LinkTarget::File(PathBuf::from(p))
    }

    fn urls(body: &str) -> Vec<&str> {
        split_links(body).into_iter().map(|r| &body[r]).collect()
    }

    #[test]
    fn notice_urls_stop_at_quotes_and_angle_brackets() {
        let url = "https://github.com/bubbleptr/domo/pull/65";
        assert_eq!(urls(&format!(r#"Review "{url}"."#)), [url]);
        assert_eq!(urls("<https://example.com>"), ["https://example.com"]);
        for delimiter in ['"', '\'', '`', '<', '>', '，', '。', '！'] {
            assert_eq!(urls(&format!("{url}{delimiter}正文")), [url]);
        }
    }

    #[test]
    fn notice_urls_keep_paired_parentheses_and_ipv6_brackets() {
        for url in ["https://en.wikipedia.org/wiki/Rust_(programming_language)", "http://[::1]", "https://x.test/(a)"] {
            assert_eq!(urls(url), [url]);
        }
        assert_eq!(urls("(see https://x.test/a)"), ["https://x.test/a"]);
        assert_eq!(urls("见 (https://x.test/(路径)).…"), ["https://x.test/(路径)"]);
        assert_eq!(urls("[http://[::1].]"), ["http://[::1]"]);
    }

    #[test]
    fn notices_link_only_explicit_web_urls_and_leave_punctuation_in_the_text() {
        assert!(urls("plain text, www.example.com javascript:alert(1) file:///tmp/log").is_empty());
        assert_eq!(urls("https://a.test starts here"), ["https://a.test"]);
        assert_eq!(urls("ends at http://b.test"), ["http://b.test"]);
        assert_eq!(urls("详情：https://a.test/路径，见下文。\n(http://b.test?q=1). 完成"), ["https://a.test/路径", "http://b.test?q=1"]);
        assert_eq!(urls("https://a.test.,;:!?)]}"), ["https://a.test"]);
        let long = format!("https://a.test/{}", "x".repeat(100_000));
        let whole = 0..long.len();
        assert_eq!(split_links(&long), [whole]);
    }

    #[test]
    fn web_links_open_and_local_paths_reveal() {
        let home = Some("/Users/me");
        assert_eq!(link_target("https://example.com/a?b=1", home), LinkTarget::Web("https://example.com/a?b=1".into()));
        assert_eq!(link_target("HTTP://example.com", home), LinkTarget::Web("HTTP://example.com".into()));
        assert_eq!(link_target("mailto:me@example.com", home), LinkTarget::Web("mailto:me@example.com".into()));
        assert_eq!(link_target("/Users/me/code/app/src/main.rs", home), file("/Users/me/code/app/src/main.rs"));
        assert_eq!(link_target("~/code/app/README.md", home), file("/Users/me/code/app/README.md"));
        assert_eq!(link_target("file:///Users/me/My%20Notes/a.md", home), file("/Users/me/My Notes/a.md"));
        assert_eq!(link_target(" /tmp/x.log ", home), file("/tmp/x.log"), "surrounding space is not part of the path");
        assert_eq!(link_target("/Users/me/My%20Notes/a.md", home), file("/Users/me/My Notes/a.md"), "Markdown links escape spaces");
        assert_eq!(link_target("~/My%20Notes/a.md", home), file("/Users/me/My Notes/a.md"));
    }

    #[test]
    fn everything_else_is_inert() {
        let home = Some("/Users/me");
        for url in ["src/app.ts", "./a.md", "../etc/passwd", "javascript:alert(1)", "file://host/share/a", "vscode://file/a", "", "~", "#top"] {
            assert_eq!(link_target(url, home), LinkTarget::Inert, "{url:?}");
        }
        assert_eq!(link_target("~/a.md", None), LinkTarget::Inert, "no home to expand against");
        assert_eq!(link_target("/a/../../etc/passwd", home), LinkTarget::Inert, "no climbing in a path to reveal");
        for escaped in ["/a/%2E%2E/%2e%2e/etc/passwd", "~/%2e%2e/%2e%2e/etc", "file:///a/%2e%2e/b", "/a/..%2Fb"] {
            assert_eq!(link_target(escaped, home), LinkTarget::Inert, "{escaped}: no climbing behind escapes either");
        }
    }
}
