"""Local JSON IPC. No task data or secrets in arguments or temporary files."""
import json
import os
from pathlib import Path
import subprocess

_ENGINE = Path(__file__).with_name("dsh-tools.exe" if os.name == "nt" else "dsh-tools")


def rust_call(op, args=None):
    request = json.dumps({"op": op, "args": args}, ensure_ascii=False, allow_nan=False).encode("utf-8")
    try:
        proc = subprocess.run([str(_ENGINE)], input=request, capture_output=True, check=True, timeout=15)
        reply = json.loads(proc.stdout)
    except (OSError, subprocess.SubprocessError, ValueError) as exc:
        raise RuntimeError("Rust engine unavailable. Run python3 scripts/build_rust.py tools.") from exc
    if reply.get("ok") is not True:
        raise ValueError(reply.get("error", "Rust engine rejected the request"))
    return reply["value"]


def video_probe(source):
    """Raw verified bytes only. Do not base64-encode an entire movie or use a temporary file."""
    result = subprocess.run([str(_ENGINE), "--video-probe"], input=source,
                            capture_output=True, check=True, timeout=15)
    return result.stdout == b"true"


def locked_file(path, *, wait):
    """Use the same lock primitive as previous Unix versions and a byte-range lock on Windows.

    Closing the returned file releases the lock in both cases. Never follow a link as a lock.
    """
    import stat
    if path.is_symlink() or (os.name == "nt" and path.is_junction()):
        raise OSError("invalid lock path")
    fd = os.open(path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
                 | getattr(os, "O_NONBLOCK", 0), 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not os.path.samestat(info, path.lstat()):
            raise OSError("invalid lock file")
        if os.name == "nt":
            import msvcrt
            import errno
            try:
                msvcrt.locking(fd, msvcrt.LK_LOCK if wait else msvcrt.LK_NBLCK, 1)
            except OSError as e:
                if e.errno in (errno.EACCES, errno.EDEADLK):
                    raise BlockingIOError("lock held") from e
                raise
        else:
            import fcntl
            fcntl.flock(fd, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
        return os.fdopen(fd, "r+b")
    except BaseException:
        os.close(fd)
        raise


def windows_powershell(script):
    shell = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    return [str(shell), "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script]


def harness_ports(executable=None):
    """Discover actual loopback listeners, restricted to known desktop executable paths."""
    if os.name == "nt":
        if executable:
            candidates = [Path(executable)]
        elif os.environ.get("DSH_DESKTOP_DIR"):
            candidates = [Path(os.environ["DSH_DESKTOP_DIR"]) / "DeepSeek Harness.exe"]
        else:
            candidates = [Path(os.environ["LOCALAPPDATA"]) / "Programs/DeepSeek Harness/DeepSeek Harness.exe",
                          Path(os.environ["ProgramFiles"]) / "DeepSeek Harness/DeepSeek Harness.exe"]
        trusted = {p for p in candidates if p.is_absolute()}
        script = """
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$rows = @(Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 | ForEach-Object {
    $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue
    if ($p.Path) { @{ path=$p.Path; port=$_.LocalPort } }
})
ConvertTo-Json -InputObject $rows -Compress
"""
        result = subprocess.run(windows_powershell(script), check=True, capture_output=True, timeout=12)
        listeners = json.loads(result.stdout.decode("utf-8-sig"))
        return {str(row["port"]) for row in listeners if Path(row["path"]) in trusted
                and type(row["port"]) is int and 0 < row["port"] <= 65535}
    app = executable or "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness"
    lines = subprocess.run(["/usr/sbin/lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"],
                           check=True, capture_output=True, timeout=10).stdout.decode(errors="replace")
    ports = set()
    pid = ""
    trusted = False
    for line in lines.splitlines():
        if line.startswith("p"):
            pid = line[1:]
            trusted = False
        elif line.startswith("cDeepSeek") and pid.isdecimal():
            result = subprocess.run(["/bin/ps", "-p", pid, "-o", "comm="], capture_output=True, timeout=5)
            trusted = result.returncode == 0 and result.stdout.decode(errors="replace").strip() == app
        elif trusted and line.startswith("n127.0.0.1:"):
            port = line.partition(":")[2]
            if port.isascii() and port.isdecimal() and 0 < int(port) <= 65535:
                ports.add(port)
    return ports
