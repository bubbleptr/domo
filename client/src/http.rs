//! Just enough HTTP/1.1 over a Unix socket for domod: one request per connection, responses framed by
//! `Content-Length` or chunked encoding (Bun streams SSE chunked), and an incremental SSE splitter.

use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Head {
    pub status: u16,
    pub chunked: bool,
    pub content_length: Option<usize>,
}

fn bad(msg: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg.into())
}

fn read_line(r: &mut impl BufRead) -> io::Result<String> {
    let mut line = String::new();
    if r.read_line(&mut line)? == 0 {
        return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "connection closed"));
    }
    Ok(line.trim_end_matches(['\r', '\n']).to_owned())
}

/// Reads the status line and headers, leaving `r` at the first byte of the body.
pub fn read_head(r: &mut impl BufRead) -> io::Result<Head> {
    let status_line = read_line(r)?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| bad(format!("bad status line: {status_line}")))?;
    let mut head = Head { status, chunked: false, content_length: None };
    loop {
        let line = read_line(r)?;
        if line.is_empty() {
            return Ok(head);
        }
        let Some((name, value)) = line.split_once(':') else { continue };
        let value = value.trim();
        match name.trim().to_ascii_lowercase().as_str() {
            "transfer-encoding" => head.chunked = value.to_ascii_lowercase().contains("chunked"),
            "content-length" => head.content_length = value.parse().ok(),
            _ => {}
        }
    }
}

/// The body after `head`, as a reader: chunks decoded, bounded by its length, or up to the close.
pub fn body<'a, R: BufRead + 'a>(head: Head, r: R) -> Box<dyn Read + 'a> {
    if head.chunked {
        Box::new(Chunked { inner: r, left: 0, done: false })
    } else if let Some(n) = head.content_length {
        Box::new(r.take(n as u64))
    } else {
        Box::new(r)
    }
}

/// Decodes `Transfer-Encoding: chunked`, however the chunks and reads split the bytes.
struct Chunked<R> {
    inner: R,
    left: usize,
    done: bool,
}

impl<R: BufRead> Read for Chunked<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.done || buf.is_empty() {
            return Ok(0);
        }
        if self.left == 0 {
            let line = read_line(&mut self.inner)?;
            let size = line.split(';').next().unwrap_or("").trim();
            self.left = usize::from_str_radix(size, 16).map_err(|_| bad(format!("bad chunk size: {line}")))?;
            if self.left == 0 {
                // Trailers, then the blank line that ends the message.
                while !read_line(&mut self.inner)?.is_empty() {}
                self.done = true;
                return Ok(0);
            }
        }
        let want = buf.len().min(self.left);
        let n = self.inner.read(&mut buf[..want])?;
        if n == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "connection closed inside a chunk"));
        }
        self.left -= n;
        if self.left == 0 {
            read_line(&mut self.inner)?; // the CRLF after the chunk's data
        }
        Ok(n)
    }
}

/// Splits an SSE byte stream into the `data` of each event. Comment frames (`: keepalive`) and frames
/// without data yield nothing; a frame split across reads waits for the rest.
#[derive(Default)]
pub struct SseSplitter {
    buf: Vec<u8>,
}

impl SseSplitter {
    pub fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        self.buf.extend_from_slice(bytes);
        let mut out = Vec::new();
        while let Some((end, sep)) = frame_end(&self.buf) {
            let frame: Vec<u8> = self.buf.drain(..end + sep).take(end).collect();
            let text = String::from_utf8_lossy(&frame);
            let data: Vec<&str> = text
                .lines()
                .filter_map(|l| l.strip_prefix("data:"))
                .map(|d| d.strip_prefix(' ').unwrap_or(d))
                .collect();
            if !data.is_empty() {
                out.push(data.join("\n"));
            }
        }
        out
    }
}

/// Where the first frame ends and how long its blank-line separator is.
fn frame_end(buf: &[u8]) -> Option<(usize, usize)> {
    (0..buf.len()).find_map(|i| {
        if buf[i..].starts_with(b"\r\n\r\n") {
            Some((i, 4))
        } else if buf[i..].starts_with(b"\n\n") {
            Some((i, 2))
        } else {
            None
        }
    })
}

fn connect(sock: &Path, method: &str, path: &str, body: Option<(&str, &[u8])>) -> io::Result<BufReader<UnixStream>> {
    let mut stream = UnixStream::connect(sock)?;
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: domod\r\nConnection: close\r\n");
    if let Some((kind, body)) = body {
        req.push_str(&format!("Content-Type: {kind}\r\nContent-Length: {}\r\n", body.len()));
    }
    req.push_str("\r\n");
    stream.write_all(req.as_bytes())?;
    if let Some((_, body)) = body {
        stream.write_all(body)?;
    }
    Ok(BufReader::new(stream))
}

/// One request on its own connection, with a JSON body if any; the status and the whole body.
pub fn request(sock: &Path, method: &str, path: &str, body: Option<&[u8]>) -> io::Result<(u16, Vec<u8>)> {
    send(sock, method, path, body.map(|b| ("application/json", b)))
}

/// [`request`] with a body of another type (a file to upload).
pub fn request_bytes(sock: &Path, method: &str, path: &str, kind: &str, body: &[u8]) -> io::Result<(u16, Vec<u8>)> {
    send(sock, method, path, Some((kind, body)))
}

fn send(sock: &Path, method: &str, path: &str, body: Option<(&str, &[u8])>) -> io::Result<(u16, Vec<u8>)> {
    let mut r = connect(sock, method, path, body)?;
    r.get_ref().set_read_timeout(Some(Duration::from_secs(30)))?;
    let head = read_head(&mut r)?;
    let mut out = Vec::new();
    self::body(head, r).read_to_end(&mut out)?;
    Ok((head.status, out))
}

/// A JSON request (GET, or PUT with a body) and its status and JSON reply. A body that isn't JSON comes back as a
/// string, so the caller can still show it.
pub fn json(sock: &Path, method: &str, path: &str, body: Option<&serde_json::Value>) -> io::Result<(u16, serde_json::Value)> {
    let bytes = body.map(|b| b.to_string().into_bytes());
    let (status, reply) = request(sock, method, path, bytes.as_deref())?;
    let value = serde_json::from_slice(&reply).unwrap_or_else(|_| String::from_utf8_lossy(&reply).into_owned().into());
    Ok((status, value))
}

/// `s` for a query string: unreserved bytes as they are, everything else `%XX`.
pub fn query_escape(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Opens `GET /events`. The stream is returned too, so another thread can shut it down to force a
/// reconnect. A read that sees nothing for longer than three keepalives fails, so a dead daemon is noticed.
pub fn open_events(sock: &Path, focused: bool) -> io::Result<(UnixStream, Box<dyn Read>)> {
    let path = if focused { "/events?focused=1" } else { "/events" };
    let mut r = connect(sock, "GET", path, None)?;
    let stream = r.get_ref().try_clone()?;
    stream.set_read_timeout(Some(Duration::from_secs(25)))?;
    let head = read_head(&mut r)?;
    if head.status != 200 {
        return Err(bad(format!("GET {path}: {}", head.status)));
    }
    Ok((stream, body(head, r)))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Hands out one byte per read, the worst split a socket can produce.
    struct Trickle<'a>(&'a [u8]);

    impl Read for Trickle<'_> {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let Some((first, rest)) = self.0.split_first() else { return Ok(0) };
            if buf.is_empty() {
                return Ok(0);
            }
            buf[0] = *first;
            self.0 = rest;
            Ok(1)
        }
    }

    fn whole(raw: &[u8]) -> (Head, Vec<u8>) {
        let mut r = BufReader::new(raw);
        let head = read_head(&mut r).unwrap();
        let mut out = Vec::new();
        body(head, r).read_to_end(&mut out).unwrap();
        (head, out)
    }

    fn trickled(raw: &[u8]) -> (Head, Vec<u8>) {
        let mut r = BufReader::with_capacity(1, Trickle(raw));
        let head = read_head(&mut r).unwrap();
        let mut out = Vec::new();
        body(head, r).read_to_end(&mut out).unwrap();
        (head, out)
    }

    #[test]
    fn content_length_bounds_the_body() {
        let raw = b"HTTP/1.1 409 Conflict\r\nContent-Type: application/json\r\nContent-Length: 27\r\n\r\n{\"error\":\"already answered\"}trailing";
        for (head, body) in [whole(raw), trickled(raw)] {
            assert_eq!(head.status, 409);
            assert_eq!(body, b"{\"error\":\"already answered\"");
        }
    }

    #[test]
    fn chunked_bodies_decode_however_the_bytes_arrive() {
        let raw = b"HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n5;ext=1\r\nhello\r\nB\r\n, chunked!!\r\n0\r\nX-Trailer: 1\r\n\r\n";
        for (head, body) in [whole(raw), trickled(raw)] {
            assert!(head.chunked);
            assert_eq!(body, b"hello, chunked!!");
        }
    }

    #[test]
    fn sse_frames_yield_data_and_skip_comments_across_any_split() {
        let stream = "data: {\"type\":\"typing\",\"delta\":\"h\u{e9}\"}\n\n: keepalive\n\ndata: a\ndata: b\r\n\r\nevent: x\n\n";
        let expected = vec!["{\"type\":\"typing\",\"delta\":\"h\u{e9}\"}".to_owned(), "a\nb".to_owned()];

        let mut sse = SseSplitter::default();
        assert_eq!(sse.push(stream.as_bytes()), expected);

        // Byte by byte, so frames and the two-byte é straddle reads.
        let mut sse = SseSplitter::default();
        let got: Vec<String> = stream.as_bytes().iter().flat_map(|b| sse.push(&[*b])).collect();
        assert_eq!(got, expected);
    }

    #[test]
    fn sse_through_a_chunked_body_whose_chunks_cut_frames_in_half() {
        let frames = "data: one\n\n: keepalive\n\ndata: two\n\n";
        let (a, b) = frames.split_at(7);
        let raw = format!("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{a}\r\n{:x}\r\n{b}\r\n0\r\n\r\n", a.len(), b.len());
        let mut r = BufReader::with_capacity(3, Trickle(raw.as_bytes()));
        let head = read_head(&mut r).unwrap();
        let mut body = body(head, r);
        let mut sse = SseSplitter::default();
        let mut got = Vec::new();
        let mut buf = [0u8; 4];
        loop {
            let n = body.read(&mut buf).unwrap();
            if n == 0 {
                break;
            }
            got.extend(sse.push(&buf[..n]));
        }
        assert_eq!(got, ["one", "two"]);
    }
}
