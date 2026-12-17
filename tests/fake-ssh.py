"""A stand-in for ssh in the tests: the "other machine" is this one.

    fake-ssh.py [-o OPTION]... -N -L 127.0.0.1:HERE:127.0.0.1:THERE TARGET   forward port HERE to THERE
    fake-ssh.py [-o OPTION]... TARGET COMMAND                                  run COMMAND with sh

With FAKE_SSH_STATE, a folder, the network of a TARGET can be broken by files in it (tests/server.py):

    down-TARGET      a new connection is never made
    cut-TARGET       the connections older than this file are dead: they accept and pass nothing on
    mute-TARGET      requests still go there, but no answer comes back
    shared-TARGET    there is a shared connection (-O check, forward, cancel), as old as this file
    log              the arguments of every call are added to it
"""
import os
import signal
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

args = sys.argv[1:]
state = Path(os.environ["FAKE_SSH_STATE"]) if os.environ.get("FAKE_SSH_STATE") else None
if state:
    with open(state / "log", "a") as f:
        f.write(" ".join(args) + "\n")
control, rest, forward, i = None, [], None, 0
while i < len(args):
    if args[i] in ("-o", "-L", "-O"):
        if args[i] == "-L":
            forward = args[i + 1]
        if args[i] == "-O":
            control = args[i + 1]
        i += 2
    elif args[i] in ("-N", "--"):
        i += 1
    else:
        rest.append(args[i])
        i += 1
target = rest[0]


def broken(what, born=0.0):
    """Whether the file ``what``-TARGET is there, and newer than ``born``."""
    try:
        return bool(state) and (state / f"{what}-{target}").stat().st_mtime > born
    except OSError:
        return False


if control:
    if not broken("shared"):
        sys.exit(255)   # no shared connection (ControlMaster)
    if control == "forward":
        proc = subprocess.Popen([sys.executable, __file__, "-N", "-L", forward, target], start_new_session=True,
                                env={**os.environ, "FAKE_SSH_SHARED": "1"}, stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        (state / ("pid-" + forward.split(":")[1])).write_text(str(proc.pid))
        while True:
            try:
                socket.create_connection(("127.0.0.1", int(forward.split(":")[1]))).close()
                break
            except OSError:
                time.sleep(0.02)
    if control == "cancel":
        try:
            os.kill(int((state / ("pid-" + forward.split(":")[1])).read_text()), signal.SIGTERM)
        except OSError:
            sys.exit(255)
    sys.exit(0)

if forward is None:
    os.execvp("sh", ["sh", "-c", " ".join(rest[1:])])

born = (state / f"shared-{target}").stat().st_mtime if os.environ.get("FAKE_SSH_SHARED") else time.time()
while broken("down") and not os.environ.get("FAKE_SSH_SHARED"):
    time.sleep(0.1)
_, here, _, there = forward.split(":")
server = socket.create_server(("127.0.0.1", int(here)))


def pipe(a, b, answer=False):
    try:
        while data := a.recv(65536):
            while broken("cut", born) or (answer and broken("mute")):
                time.sleep(0.1)
            b.sendall(data)
    except OSError:
        pass
    finally:
        for s in (a, b):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


while True:
    conn, _ = server.accept()
    try:
        out = socket.create_connection(("127.0.0.1", int(there)))
    except OSError:
        conn.close()
        continue
    threading.Thread(target=pipe, args=(conn, out), daemon=True).start()
    threading.Thread(target=pipe, args=(out, conn, True), daemon=True).start()
