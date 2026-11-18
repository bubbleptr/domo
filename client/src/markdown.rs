//! Where a link in a message leads. Messages are written by models, so a link only opens a web page (the system's
//! browser, through `Tx::open_url`) or reveals an existing local file in Finder; it never runs anything.

use std::path::PathBuf;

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
