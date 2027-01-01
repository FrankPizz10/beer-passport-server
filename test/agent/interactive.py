"""Exercise the real hidden TTY prompt with a synthetic emulator password."""
import os
import pty
import select
import sys
import time

password = os.environ.pop("BP_TEST_PASSWORD").encode()
pid, master = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
output = bytearray()
sent = False
deadline = time.monotonic() + 45
try:
    while time.monotonic() < deadline:
        ready, _, _ = select.select([master], [], [], 1)
        if ready:
            try:
                chunk = os.read(master, 65536)
            except OSError:
                break
            if not chunk:
                break
            output.extend(chunk)
            if len(output) > 1024 * 1024:
                break
            if not sent and b"Dedicated agent password: " in output:
                os.write(master, password + b"\n")
                sent = True
    else:
        os.kill(pid, 9)
    _, status = os.waitpid(pid, 0)
    ok = sent and os.waitstatus_to_exitcode(status) == 0 and password not in output and b'"snapshot_digest"' in output
    if not ok:
        print("TTY check failed: prompt=%s exit=%s echoed=%s report=%s" %
              (sent, os.waitstatus_to_exitcode(status), password in output, b'"snapshot_digest"' in output),
              file=sys.stderr)
    sys.exit(0 if ok else 1)
finally:
    os.close(master)
