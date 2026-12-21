"""Extract the verified Desktop payload without launching the vendor installer."""
import hashlib
import mmap
from pathlib import Path
import struct
import sys

# Both hashes describe the same vendor x64 Desktop 0.3.0-rc.4 as windows-smoke.ps1.
# The outer NSIS container does not expose an entry literally named app.7z.
PAYLOAD_SHA256 = "c7a075156dbef8e0e79f36c7e63925db4b1403264985e8c78f5fa0d3422684e3"
MAGIC = b"7z\xbc\xaf\x27\x1c"


def extract(installer, destination):
    with installer.open("rb") as file, mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as data:
        offset = data.find(MAGIC)
        while 0 <= offset <= len(data) - 32:
            # The next header's offset is relative to the end of the 32-byte start header.
            start, length = struct.unpack_from("<QQ", data, offset + 12)
            end = offset + 32 + start + length
            if end <= len(data):
                with memoryview(data)[offset:end] as payload:
                    if hashlib.sha256(payload).hexdigest() == PAYLOAD_SHA256:
                        with destination.open("xb") as output:
                            output.write(payload)
                        return
            offset = data.find(MAGIC, offset + 1)
    raise ValueError("Cannot locate the verified Desktop 0.3.0-rc.4 payload")


if __name__ == "__main__":
    extract(Path(sys.argv[1]), Path(sys.argv[2]))
