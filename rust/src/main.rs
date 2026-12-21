//! Private JSON stdin/stdout adapter for local command-line tools.
use std::io::{self, Read, Write};
#[path = "tools/movie.rs"]
mod movie;

fn main() -> io::Result<()> {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--video-probe")) {
        let valid = movie::probe(io::stdin().lock())?;
        return io::stdout().write_all(if valid { b"true" } else { b"false" });
    }
    let mut input = Vec::new();
    io::stdin().read_to_end(&mut input)?;
    io::stdout().write_all(&dsh_core::process(&input))
}
