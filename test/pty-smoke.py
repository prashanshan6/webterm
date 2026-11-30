"""Run webterm in a pseudo-terminal, the way a person would, and check that a
page appears and that Ctrl+Q quits.

    python3 test/pty-smoke.py <word expected on screen> <webterm> [arguments...]

Used by the release workflow on machines where there is no terminal. Works on
Linux and macOS.
"""

import fcntl
import os
import pty
import re
import select
import struct
import sys
import termios
import time

expected = sys.argv[1].encode()
command = sys.argv[2:]

pid, fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.execvp(command[0], command)

fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 100, 0, 0))
output = b""
started = time.time()
quit_sent = None
status = None
while time.time() - started < 90:
    readable, _, _ = select.select([fd], [], [], 0.25)
    if readable:
        try:
            data = os.read(fd, 65536)
        except OSError:  # Linux reports the far end closing as an error
            data = b""
        if not data:
            break
        output += data
    if quit_sent is None and expected in output:
        os.write(fd, b"\x11")  # Ctrl+Q
        quit_sent = time.time()
    finished, code = os.waitpid(pid, os.WNOHANG)
    if finished:
        status = code
        break

# The terminal closing means the program is on its way out; give it a moment.
deadline = time.time() + 15
while status is None and time.time() < deadline:
    finished, code = os.waitpid(pid, os.WNOHANG)
    if finished:
        status = code
    else:
        time.sleep(0.1)

if status is None:
    try:
        os.kill(pid, 9)
    except OSError:
        pass
    os.waitpid(pid, 0)
    status = -1

seen = expected in output
if seen and quit_sent is not None and status == 0:
    print("ok: %r appeared and Ctrl+Q quit after %.1f s" % (expected.decode(), time.time() - started))
    sys.exit(0)

print("FAILED: page shown=%s, quit sent=%s, exit status=%s" % (seen, quit_sent is not None, status))
print("What the terminal received, without escape sequences:")
text = re.sub(rb"\x1b\[[0-9;?<>=]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1bP.*?\x1b\\\\", b"", output, flags=re.S)
print(re.sub(rb"[^\x20-\x7e\n]", b" ", text)[-3000:].decode())
sys.exit(1)
