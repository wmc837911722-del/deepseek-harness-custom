"""POSIX PTY bridge. Raw input/output on stdin/stdout, !HH sizes on fd 3."""
import errno
import fcntl
import os
import select
import signal
import struct
import subprocess
import sys
import termios
import time

CONTROL = 3
CHUNK = 32768
stopping = False


def request_stop(*_):
    global stopping
    stopping = True


def set_size(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def start():
    pid, fd = os.forkpty()
    if pid == 0:
        try:
            os.close(CONTROL)
            for signum in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM, signal.SIGPIPE):
                signal.signal(signum, signal.SIG_DFL)
            set_size(0, int(sys.argv[1]), int(sys.argv[2]))
            os.execv(sys.argv[3], sys.argv[3:])
        except OSError as error:
            os.write(2, f"无法启动终端程序：{error.strerror}\r\n".encode())
            os._exit(127)
    return pid, fd


def shutdown(pid, fd):
    # Interactive shells give each job a separate process group. Find the
    # children of just this PTY session, not detached jobs or sibling tabs.
    members = {pid}
    try:
        foreground = os.tcgetpgrp(fd)
        if foreground > 1 and os.getsid(foreground) == pid:
            members.add(foreground)
    except OSError:
        pass
    try:
        processes = subprocess.check_output(
            ["/bin/ps", "-ax", "-o", "pid="], stderr=subprocess.DEVNULL, timeout=0.4
        )
        for token in processes.split():
            if token.isdigit():
                candidate = int(token)
                try:
                    if candidate > 1 and os.getsid(candidate) == pid:
                        members.add(candidate)
                except OSError:
                    pass  # an unrelated process exited during enumeration
    except (OSError, subprocess.SubprocessError):
        pass
    for sig, pause in [(signal.SIGHUP, 0.1), (signal.SIGTERM, 0.2), (signal.SIGKILL, 0)]:
        # Keep the leader unreaped through escalation to prevent SID reuse.
        # macOS killpg can fail with EPERM for a group of exiting processes.
        for member in members:
            try:
                if os.getsid(member) == pid:
                    os.kill(member, sig)
            except OSError:
                pass
        if pause:
            time.sleep(pause)
    # Darwin can hold an exiting job in ttywait with queued, unread output.
    # The master must be closed BEFORE waitpid in that case.
    os.close(fd)
    return os.waitpid(pid, 0)[1]


def pump(pid, fd):
    incoming, outgoing, sizes = bytearray(), bytearray(), bytearray()
    # Observe process exit without reaping the leader until its session is
    # drained. macOS Python lacks waitid, so subscribe to NOTE_EXIT there.
    deadline = None
    ended = False
    watcher = None
    pty_open = True
    try:
        if not hasattr(os, "waitid"):
            watcher = select.kqueue()
            watch = select.kevent(pid, filter=select.KQ_FILTER_PROC,
                                  flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
                                  fflags=select.KQ_NOTE_EXIT)
            try:
                watcher.control([watch], 0, 0)
            except ProcessLookupError:
                ended = True
        for stream in (0, 1, CONTROL, fd):
            os.set_blocking(stream, False)
        while not stopping:
            # Bound both directions independently. A stalled desktop must not
            # prevent a close command, or block the bridge in a write forever.
            readers, writers = [CONTROL], []
            if pty_open and len(outgoing) < CHUNK:
                readers.append(fd)
            if not ended and pty_open and len(incoming) < CHUNK:
                readers.append(0)
            if outgoing:
                writers.append(1)
            if incoming and pty_open:
                writers.append(fd)
            readable, writable, _ = select.select(readers, writers, [], 0.12)
            if CONTROL in readable:
                msg = os.read(CONTROL, CHUNK)
                if not msg:
                    break
                sizes.extend(msg)
                end = len(sizes) // 4 * 4
                if end and pty_open:
                    set_size(fd, *struct.unpack_from("!HH", sizes, end - 4))
                    del sizes[:end]
            if 0 in readable:
                data = os.read(0, CHUNK)
                if not data:
                    break
                incoming.extend(data)
            if fd in readable:
                try:
                    data = os.read(fd, CHUNK)
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    data = b""
                if data:
                    outgoing.extend(data)
                else:
                    pty_open = False
            if 1 in writable:
                del outgoing[:os.write(1, outgoing)]
            if fd in writable and pty_open:
                try:
                    del incoming[:os.write(fd, incoming)]
                except BlockingIOError:
                    pass
            if not ended:
                if watcher is not None:
                    ended = bool(watcher.control(None, 1, 0))
                else:
                    ended = os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None
            if ended:
                if deadline is None:
                    deadline = time.monotonic() + 0.4
                elif time.monotonic() >= deadline:
                    # A background producer must not keep this PTY alive.
                    break
            if ended and not outgoing:
                # Drain final PTY bytes. A grandchild keeping the slave open
                # must not keep an already finished tab alive indefinitely.
                if not pty_open or fd not in select.select([fd], [], [], 0)[0]:
                    break
    except (BrokenPipeError, ConnectionResetError):
        pass
    finally:
        if watcher is not None:
            watcher.close()
        done = shutdown(pid, fd)
    if os.WIFEXITED(done):
        return os.WEXITSTATUS(done)
    return 128 + os.WTERMSIG(done)


if __name__ == "__main__":
    for signal_id in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
        signal.signal(signal_id, request_stop)
    sys.exit(pump(*start()))
