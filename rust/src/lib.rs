//! Portable decision engine. The host owns I/O, UI, credentials and scheduling.
#![deny(unsafe_code)]
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[cfg(feature = "bots")]
mod bots;
#[cfg(feature = "codex")]
mod codex;
#[cfg(feature = "codingns")]
mod codingns;
#[cfg(feature = "git-env")]
mod git_env;
#[cfg(feature = "im")]
mod im;
#[cfg(feature = "installer")]
mod installer;
#[cfg(feature = "tools")]
mod tools;
#[cfg(feature = "workbench")]
mod workbench;

#[cfg(any(feature = "bots", feature = "tools"))]
fn contact_handle(id: &str) -> String {
    use sha2::{Digest, Sha256};
    let hash = format!("{:x}", Sha256::digest(id));
    format!("wx-{}", &hash[..24])
}

#[derive(Deserialize)]
struct Request {
    op: String,
    #[serde(default)]
    args: Value,
}

pub fn dispatch(operation: &str, args: Value) -> Result<Value, String> {
    let (domain, op) = operation
        .split_once('.')
        .ok_or("Missing operation domain")?;
    match domain {
        #[cfg(feature = "bots")]
        "bots" => bots::dispatch(op, args),
        #[cfg(feature = "codex")]
        "codex" => codex::dispatch(op, args),
        #[cfg(feature = "codingns")]
        "codingns" => codingns::dispatch(op, args),
        #[cfg(feature = "im")]
        "im" => im::dispatch(op, args),
        #[cfg(feature = "tools")]
        "tools" => tools::dispatch(op, args),
        #[cfg(feature = "git-env")]
        "workbench" if op == "gitEnv" => Ok(git_env::select(args)),
        #[cfg(feature = "workbench")]
        "workbench" => workbench::dispatch(op, args),
        #[cfg(feature = "installer")]
        "installer" => installer::dispatch(op, args),
        _ => Err(format!("Unsupported domain: {domain}")),
    }
}

// Keep the public JSON envelope, but serialize the owned result directly.
// Building another serde_json::Value here would copy the entire payload.
#[derive(Serialize)]
#[serde(untagged)]
enum Response {
    Success { ok: bool, value: Value },
    Failure { ok: bool, error: String },
}

fn evaluate(bytes: &[u8]) -> Response {
    match serde_json::from_slice::<Request>(bytes)
        .map_err(|err| format!("Invalid request: {err}"))
        .and_then(|req| dispatch(&req.op, req.args))
    {
        Ok(value) => Response::Success { ok: true, value },
        Err(error) => Response::Failure { ok: false, error },
    }
}

pub fn process(bytes: &[u8]) -> Vec<u8> {
    serde_json::to_vec(&evaluate(bytes)).expect("JSON response")
}

// An isolated synchronous instance per JS realm. The caller can only write
// into a Rust-owned buffer. No raw pointer from the host is dereferenced.
#[cfg(target_arch = "wasm32")]
#[allow(unsafe_code)] // exported symbol names only
mod wasm {
    use std::cell::RefCell;
    thread_local! { pub(crate) static BUFFER: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) }; }

    #[unsafe(no_mangle)]
    pub extern "C" fn reserve_input(size: usize) -> *mut u8 {
        BUFFER.with_borrow_mut(|buf| {
            buf.resize(size, 0);
            buf.as_mut_ptr()
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn execute() -> *const u8 {
        BUFFER.with_borrow_mut(|buf| {
            // Decoding and dispatch own their data. Reuse the input allocation
            // only after evaluate has finished reading the request.
            let response = super::evaluate(buf);
            buf.clear();
            serde_json::to_writer(&mut *buf, &response).expect("JSON response");
            buf.as_ptr()
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn result_size() -> usize {
        BUFFER.with_borrow(Vec::len)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn invalid_requests_fail_closed() {
        for data in [
            b"[]".as_slice(),
            br#"{"op":"bad"}"#,
            br#"{"op":"other.op"}"#,
        ] {
            let reply: Value = serde_json::from_slice(&process(data)).unwrap();
            assert_eq!(reply["ok"], false);
            assert!(reply["error"].is_string());
        }
    }
}
