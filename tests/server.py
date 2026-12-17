"""Test of the server: threads, conversions, files that vanish, ssh connections that die, --wait. See tests/README.md.

Most of it runs the server inside this process. pandoc is a fake one that takes as long as the
test says and writes its "PDF" in two halves; ssh is tests/fake-ssh.py, whose network the test breaks.
"""
import contextlib
import http.client
import json
import os
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
PORT = int(os.environ.get("SERVER_PORT") or 8991)   # and the two after it
TMP = Path(tempfile.mkdtemp(prefix="just-doc-server-"))
STATE, BIN, SITE = TMP / "state", TMP / "bin", TMP / "site"
for folder in (STATE, BIN, SITE, TMP / "config" / "just-doc"):
    folder.mkdir(parents=True)
(TMP / "config" / "just-doc" / "config.json").write_text(json.dumps(
    {"ssh": f"{sys.executable} {REPO / 'tests' / 'fake-ssh.py'}"}))
(BIN / "pandoc").write_text(f"""#!{sys.executable}
import sys, time
from pathlib import Path
state, text = Path({str(STATE)!r}), sys.stdin.read()
with open(state / "pandoc", "a") as f:
    f.write(text.strip() + "\\n")
with open(sys.argv[sys.argv.index("-o") + 1], "w") as f:
    f.write("%PDF-1.4\\n")
    f.flush()
    time.sleep(float((state / "delay").read_text()))
    f.write(text + "%%EOF")
""")
(BIN / "hc").write_text("#!/bin/sh\nexit 0\n")
for tool in BIN.iterdir():
    tool.chmod(0o755)
(STATE / "delay").write_text("0")
for mark in ("HC_TERMINAL_ID", "HC_SCOPE", "WAYLAND_DISPLAY", "DISPLAY", "JUST_DOC_BUILD"):
    os.environ.pop(mark, None)
os.environ.update(XDG_CACHE_HOME=str(TMP / "cache"), XDG_CONFIG_HOME=str(TMP / "config"), FAKE_SSH_STATE=str(STATE),
                  PATH=f"{BIN}:{os.environ['PATH']}", GIT_CONFIG_GLOBAL="/dev/null",
                  GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t")
sys.path.insert(0, str(REPO))
import just_doc as jd  # noqa: E402

failed = 0
procs = []


def check(name, ok, info=""):
    global failed
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + ("" if ok else f"  {str(info)[:400]}"), flush=True)
    failed += not ok


def until(what, seconds=10):
    """Return the first true value of ``what()``, or None after ``seconds``."""
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        with contextlib.suppress(Exception):
            if got := what():
                return got
        time.sleep(0.02)
    return None


def serve(port):
    """Start a just-doc inside this process; return its tabs."""
    tabs = jd.Tabs()
    server = jd.Server(("127.0.0.1", port), jd.make_handler(tabs))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return tabs


def ask(port, path, body=None, timeout=60):
    """Send a request; return the status, the answer and the seconds it took."""
    began = time.monotonic()
    req = urllib.request.Request(f"http://127.0.0.1:{port}/{path}", headers={"Content-Type": "application/json"},
                                 data=None if body is None else json.dumps(body).encode())
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            code, text = resp.status, resp.read()
    except urllib.error.HTTPError as exc:
        code, text = exc.code, exc.read()
    with contextlib.suppress(ValueError):
        text = json.loads(text)
    return code, text, time.monotonic() - began


def tab(port, key):
    return next(t for t in ask(port, "api/tabs")[1]["tabs"] if t["id"] == key)


def converted():
    """The texts that the fake pandoc converted so far."""
    return (STATE / "pandoc").read_text().split("\n")[:-1] if (STATE / "pandoc").exists() else []


def break_network(what, target):
    (STATE / f"{what}-{target}").write_text("")


def mend_network(what, target):
    (STATE / f"{what}-{target}").unlink(missing_ok=True)


def window(port):
    """Connect as a window does; return its socket."""
    sock = socket.create_connection(("127.0.0.1", port))
    sock.sendall(b"GET /api/events HTTP/1.0\r\n\r\n")
    sock.recv(100)
    return sock


def command(*args):
    """Start a just-doc command."""
    proc = subprocess.Popen([sys.executable, "-c", "import just_doc; just_doc.main()", *map(str, args), "--port", str(PORT + 2),
                             "--no-window"], cwd=REPO, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    procs.append(proc)
    return proc


def commits(tabs):
    """A git commit while documents are open: nothing waits for the conversions it causes."""
    def git(*args):
        subprocess.run(["git", "-C", str(SITE), *args], check=True, capture_output=True)
    git("init", "-q")
    a, b, built = SITE / "a.md", SITE / "b.md", SITE / "built.pdf"
    a.write_text("a one")
    b.write_text("b one")
    built.write_bytes(b"%PDF-built one")
    (SITE / ".gitignore").write_text("*.pdf\n")
    git("add", ".")
    git("commit", "-qm", "1")
    for doc in (a, b, built):
        tabs.open(doc)
    sock = window(PORT)
    until(lambda: jd.kept(b, "commit").exists() and jd.kept(a, "commit").exists() and len(tabs.logs) == 3 and not tabs.committing)
    (STATE / "delay").write_text("2")
    time.sleep(1.1)   # the files are older than the commit by more than a second, as file times go
    a.write_text("a two")
    b.write_text("b two")
    built.write_bytes(b"%PDF-built two")
    count = len(converted())
    git("commit", "-qam", "2")
    worst, copied = 0, None
    end = time.monotonic() + 15
    while time.monotonic() < end and not (len(converted()) >= count + 2 and not tabs.committing):
        worst = max(worst, ask(PORT, "api/tabs")[2])
        if copied is None and jd.kept(built, "commit").exists() and jd.kept(built, "commit").read_bytes() == b"%PDF-built two":
            copied = bool(tabs.committing)
        time.sleep(0.02)
    (STATE / "delay").write_text("0")
    check("a git commit with conversions of 2 s each: /api/tabs answers meanwhile", worst < 0.5, f"{worst:.2f} s")
    check("each document is converted once", sorted(converted()[count:]) == ["a two", "b two"], converted()[count:])
    check("a PDF that is not in git is copied without waiting for them", copied is True, copied)
    built.write_bytes(b"%PDF-built three")
    check("gb shows that PDF as it was at the commit", ask(PORT, f"api/before?k=commit&d={jd.tab_key(built)}")[1] == b"%PDF-built two")
    check("gb shows the markdown file of the commit", b"a two" in ask(PORT, f"api/before?k=commit&d={jd.tab_key(a)}")[1])
    sock.close()


def shared_state():
    """Tabs open and close while other requests read the list."""
    docs = [SITE / f"page{i}.html" for i in range(40)]
    for doc in docs:
        doc.write_text("x")
    tabs, errors, stop = jd.Tabs(), [], threading.Event()

    def churn(some):
        while not stop.is_set():
            for doc in some:
                tabs.open(doc, True, "t1")
            for doc in some:
                tabs.close(jd.tab_key(doc, True))

    def look():
        while not stop.is_set():
            try:
                tabs.listing()
                json.dumps(tabs.session())
                tabs.latest("t1")
            except RuntimeError as exc:
                errors.append(str(exc))
    was = sys.getswitchinterval()
    sys.setswitchinterval(1e-6)
    threads = [threading.Thread(target=churn, args=(docs[:20],)), threading.Thread(target=churn, args=(docs[20:],)),
               threading.Thread(target=look), threading.Thread(target=look)]
    for t in threads:
        t.start()
    time.sleep(2)
    stop.set()
    for t in threads:
        t.join()
    sys.setswitchinterval(was)
    check("the list of tabs can be read while tabs open and close", not errors, f"{len(errors)}: {errors[:1]}")


def conversions():
    """A conversion is never seen half done, done once, and done again for a file saved meanwhile."""
    doc = SITE / "c.md"
    out = jd.kept(doc, "shown")
    doc.write_text("c one")
    (STATE / "delay").write_text("1")
    count = len(converted())
    others = [subprocess.Popen([sys.executable, "-c", f"import just_doc, pathlib; just_doc.shown_pdf(pathlib.Path({str(doc)!r}))"],
                               cwd=REPO) for _ in range(2)]
    threads = [threading.Thread(target=jd.shown_pdf, args=(doc,)) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    for other in others:
        other.wait()
    check("two processes and two threads at once: one conversion", converted()[count:] == ["c one"], converted()[count:])

    doc.write_text("c two")
    thread = threading.Thread(target=jd.shown_pdf, args=(doc,))
    thread.start()
    until(lambda: converted()[-1] == "c two")
    doc.write_text("c three")
    half = 0
    while thread.is_alive():
        half += not out.read_bytes().endswith(b"%%EOF")
    check("no reader gets half a PDF", not half, half)
    (STATE / "delay").write_text("0")
    check("a file saved during its conversion is converted again", b"c three" in jd.shown_pdf(doc).read_bytes())
    doc.write_text("c four")
    os.utime(doc, (1e9, 1e9))
    check("and one that was replaced by an older one", b"c four" in jd.shown_pdf(doc).read_bytes())


def vanishing(tabs):
    """A file that is missing for a moment is not gone; one that stays away is."""
    doc = SITE / "v.html"
    doc.write_text("one")
    os.utime(doc, (time.time() - 100, time.time() - 100))
    tabs.open(doc, True)
    key = jd.tab_key(doc, True)
    stamp = tab(PORT, key)["file"]
    doc.unlink()
    threading.Timer(1, doc.write_text, ("two",)).start()
    stamps = set()
    while not doc.exists():
        stamps.add(tab(PORT, key)["file"])
    check("a file missing for a second keeps its time", stamps == {stamp}, stamps)
    check("then it has the new one", until(lambda: tab(PORT, key)["file"] > stamp, 4))
    doc.unlink()
    threading.Timer(0.5, doc.write_text, ("three",)).start()
    code, info, _ = ask(PORT, f"api/info?d={key}")
    check("/api/info answers while it is missing", code == 200 and info["file"] > stamp, info)
    code, page, _ = ask(PORT, f"live/{key}/v.html")
    check("a page that is loaded meanwhile waits for it", (code, page) == (200, b"three"), (code, page))
    until(lambda: tab(PORT, key)["file"] > stamp)
    doc.unlink()
    began = time.monotonic()
    check("a file that stays away is gone", until(lambda: tab(PORT, key)["file"] == 0, 8))
    check("after about 5 s", 4 < time.monotonic() - began < 7, time.monotonic() - began)
    code, _, took = ask(PORT, f"live/{key}/v.html")
    got = ask(PORT, f"api/wait?d={key}&s=5")[1]
    check("the page shows the error, and so does --wait", code == 404 and took < 1 and "not there" in (got["error"] or ""), (code, took, got))
    tabs.close(key)


def machines(tabs):
    """Connections to other machines that die, do not come up, or lose the answer."""
    there = serve(PORT + 1)
    doc = SITE / "there.pdf"
    doc.write_bytes(b"%PDF-there")
    there.open(doc)
    threading.Thread(target=jd.watch_remote, args=(tabs,), daemon=True).start()
    keys = {}
    for name in ("alpha", "beta"):
        code, got, _ = ask(PORT, "api/remote", {"machine": name, "port": PORT + 1, "id": jd.tab_key(doc), "name": doc.name,
                                                "path": str(doc), "file": 1, "live": False})
        keys[name] = next(k for k, info in tabs.remote_tabs() if info["machine"] == name) if code == 200 else None
        check(f"a document of {name} opens", code == 200, got)
    alpha, beta = keys["alpha"], keys["beta"]
    check("its PDF comes through", ask(PORT, f"doc?d={alpha}")[1] == b"%PDF-there")
    check("its tab is not offline", tab(PORT, alpha)["offline"] is False)

    def save(key, text):
        return ask(PORT, f"api/annotations?d={key}", {"annots": [{"id": "k", "comment": text, "text": "x", "rects": [],
                                                                  "created": jd.now_stamp()}]})

    def saved():
        return jd.load_comments(doc)["annots"][0]["comment"]

    break_network("cut", "alpha")
    code, got, took = save(alpha, "after the cut")
    check("a comment is saved after the connection died", code == 200 and saved() == "after the cut" and took < 10, (code, got, took))

    break_network("cut", "alpha")
    break_network("down", "alpha")
    result = []
    threads = [threading.Thread(target=lambda: result.append(save(alpha, "lost"))) for _ in range(3)]
    for t in threads:
        t.start()
    slowest = 0
    while any(t.is_alive() for t in threads):
        slowest = max(slowest, ask(PORT, f"doc?d={beta}")[2], ask(PORT, "api/tabs")[2])
        time.sleep(0.05)
    check("a machine that is not reached: 502 within 16 s, for every request", [r[0] for r in result] == [502] * 3
          and max(r[2] for r in result) < 16, result)
    check("another machine and the local tabs answer meanwhile", slowest < 1, slowest)
    check("its tab is offline, the other is not", tab(PORT, alpha)["offline"] is True and tab(PORT, beta)["offline"] is False)
    mend_network("down", "alpha")
    sock = window(PORT)
    check("it is found again by itself", until(lambda: tab(PORT, alpha)["offline"] is False, 20))
    sock.close()

    # a request that arrives there, with the answer lost, is not sent again unless that does no harm
    ask(PORT, f"doc?d={alpha}")
    hands = there.handed.get(jd.tab_key(doc), 0)
    break_network("mute", "alpha")
    # this connection dies, and a new one would work
    threading.Timer(1, lambda: (break_network("cut", "alpha"), mend_network("mute", "alpha"))).start()
    code, got, took = ask(PORT, f"api/done?d={alpha}", {})
    check("a Ctrl+Enter whose answer is lost is an error, and not sent twice",
          code == 502 and there.handed[jd.tab_key(doc)] == hands + 1, (code, got, there.handed, hands))

    # the user's own shared connection (ControlMaster)
    break_network("shared", "gamma")   # there is one
    info = {"machine": "gamma", "port": PORT + 1, "id": jd.tab_key(doc), "name": doc.name, "path": str(doc), "file": 1, "live": False}
    ask(PORT, "api/remote", info)
    gamma = next(k for k, i in tabs.remote_tabs() if i["machine"] == "gamma")
    check("a shared connection is used", tabs.forwards.open[("gamma", PORT + 1)][0] is None and not [
        line for line in (STATE / "log").read_text().splitlines() if line.startswith("-N") and "ControlPath" in line and "gamma" in line])
    time.sleep(0.05)
    break_network("cut", "gamma")
    code, got, took = save(gamma, "past the shared one")
    check("when it is dead, an own connection takes over", code == 200 and saved() == "past the shared one" and took < 15
          and tabs.forwards.open[("gamma", PORT + 1)][0] is not None, (code, got, took))
    calls = [line.split()[1] for line in (STATE / "log").read_text().splitlines() if line.startswith("-O")]
    check("and the shared one is left running", set(calls) <= {"check", "forward", "cancel"}, set(calls))
    for key in (alpha, beta, gamma):
        tabs.close(key)
    tabs.forwards.reap(everything=True)
    check("all forwards are closed at the end", not tabs.forwards.open and not tabs.forwards.procs)


def waiting(tabs):
    """A Ctrl+Enter reaches a --wait that is there, and waits for one that is not."""
    doc = SITE / "w.pdf"
    doc.write_bytes(b"%PDF-w")
    tabs.open(doc)
    key = jd.tab_key(doc)
    gone = socket.create_connection(("127.0.0.1", PORT))
    gone.sendall(f"GET /api/wait?d={key}&s=20 HTTP/1.0\r\n\r\n".encode())
    until(lambda: tab(PORT, key)["waits"])
    gone.close()
    ask(PORT, f"api/done?d={key}", {})
    until(lambda: not tab(PORT, key)["waits"])
    check("a Ctrl+Enter is not given to a --wait that went away", tab(PORT, key)["pending"])
    check("also when that is noticed only then", tabs.wait(key, 1, gone=lambda: True) is False and tab(PORT, key)["pending"])
    check("the next --wait gets it", ask(PORT, f"api/wait?d={key}&s=1")[1]["done"])
    check("after that nobody waits", ask(PORT, f"api/done?d={key}", {})[1]["listening"] is False)
    ask(PORT, f"api/wait?d={key}&s=1")
    ask(PORT, f"api/wait?d={key}&s=0")
    check("between two questions of a --wait it counts as waiting", ask(PORT, f"api/done?d={key}", {})[1]["listening"] is True)

    # the command dies after the server took the Ctrl+Enter for it, and before the answer is sent
    until(lambda: not tabs.listens(key))
    lost = socket.create_connection(("127.0.0.1", PORT))
    lost.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
    mark_seen = jd.mark_seen
    jd.mark_seen = lambda *args: (lost.close(), time.sleep(0.2))
    lost.sendall(f"GET /api/wait?d={key}&s=20 HTTP/1.0\r\n\r\n".encode())
    until(lambda: not tab(PORT, key)["pending"])
    time.sleep(0.5)
    jd.mark_seen = mark_seen
    check("a Ctrl+Enter whose answer cannot be sent is kept too", tab(PORT, key)["pending"])
    tabs.close(key)


def stopping(tabs):
    """Q (Tabs.stop_wait) ends a --wait, also between two polls, and a later --wait is not touched; the wake line is quoted."""
    doc = SITE / "q.pdf"
    doc.write_bytes(b"%PDF-q")
    tabs.open(doc)
    key = jd.tab_key(doc)
    check("Q with nobody waiting stops nothing", tabs.stop_wait(key) is False and tabs.stops.get(key, 0) == 0)
    got = []
    waiter = threading.Thread(target=lambda: got.append(tabs.wait(key, 20)), daemon=True)
    waiter.start()
    until(lambda: tabs.listens(key))
    check("Q stops the --wait that waits", tabs.stop_wait(key) is True)
    check("and the light is off at once, before the command has left", not tabs.listens(key) and tab(PORT, key)["waits"] == 0)
    waiter.join(5)
    check("the command gets the stop, not a hand-over", got == [jd.STOPPED] and not tab(PORT, key)["pending"], got)
    # between two polls: the first ran out, then Q, then the next poll (with the count the command knew)
    before = tabs.stops.get(key, 0)
    check("a poll that runs out is False", tabs.wait(key, 0.1, since=before) is False and tabs.listens(key))
    check("Q between two polls counts", tabs.stop_wait(key) is True and not tabs.listens(key))
    check("the next poll is stopped at once", tabs.wait(key, 5, since=before) == jd.STOPPED)
    check("a poll without a count (a new command) is not", tabs.wait(key, 0.2) is False)
    # a hand-over that was not taken is delivered, not lost to a stop
    ask(PORT, f"api/done?d={key}", {})
    check("a hand-over wins over an old stop", tabs.wait(key, 5, since=before) is True)
    tabs.close(key)
    path = SITE / "a b" / "it's here.pdf"
    check("the wake line quotes the path for the shell",
          jd.wake_message(path, False) == "The author handed over comments on it's here.pdf in just-doc. Run this, then answer them (just-doc --guide says how): "
          f"just-doc '{SITE}/a b/it'\"'\"'s here.pdf' --wait")
    check("and has --live for a live page", jd.wake_message(SITE / "p.html", True).endswith(f"just-doc {SITE}/p.html --live --wait"))


def waking(tabs):
    """The message to the assistant: taken while hc still sends, and an assistant that does not come."""
    doc = SITE / "wake.pdf"
    doc.write_bytes(b"%PDF-w")
    tabs.open(doc, terminal="T9")
    key, sent, was = jd.tab_key(doc), [], (jd.hc_session, jd.hc_send, tabs.AGAIN)
    go = threading.Event()
    jd.hc_session = lambda terminal: "agent"
    jd.hc_send = lambda terminal, text: (sent.append(terminal), go.wait(5)) and True
    try:
        tabs.hand(key)
        until(lambda: len(sent) == 1)
        check("the --wait takes it while hc still sends", tabs.wait(key, 1) is True)
        go.set()
        time.sleep(0.3)
        check("then nothing is left of that message", key not in tabs.wake, tabs.wake)
        tabs.hand(key)
        check("the next hand-over is told", until(lambda: len(sent) == 2 and tabs.wake.get(key) == "sent"), sent)
        tabs.hand(key)
        time.sleep(0.3)
        check("a Ctrl+Enter right after it sends nothing", len(sent) == 2, sent)
        tabs.AGAIN = 0.1
        tabs.hand(key)
        check("one after the assistant did not come tells it again", until(lambda: len(sent) == 3), sent)
    finally:
        jd.hc_session, jd.hc_send, tabs.AGAIN = was
        tabs.close(key)


def restarted():
    """A --wait goes on when its just-doc is started again, and ends when it is quit."""
    doc = SITE / "r.pdf"
    doc.write_bytes(b"%PDF-r")
    port = PORT + 2
    start = [sys.executable, "-c", f"import just_doc; just_doc.run_server({port}, False)"]
    jd.save_session(port, [{"path": str(doc), "live": False, "focus": True, "opened": 7}])
    key = jd.tab_key(doc)
    server = subprocess.Popen(start, cwd=REPO, stdout=subprocess.DEVNULL)
    procs.append(server)
    until(lambda: tab(port, key))
    check("the count of opened documents is kept over a restart", ask(port, "api/tabs")[1]["opened"] == 7)
    proc = command(doc, "--wait")
    until(lambda: tab(port, key)["waits"], 20)
    server.send_signal(signal.SIGTERM)
    server.wait()
    time.sleep(1)
    check("a --wait stays when its just-doc stops", proc.poll() is None)
    server = subprocess.Popen(start, cwd=REPO, stdout=subprocess.DEVNULL)
    procs.append(server)
    check("and waits on the next one", until(lambda: tab(port, key)["waits"], 15))
    with contextlib.suppress(OSError):
        ask(port, f"api/done?d={key}", {})
    with contextlib.suppress(subprocess.TimeoutExpired):
        proc.wait(10)
    check("which gives it the Ctrl+Enter", proc.poll() == 0 and "0 open comment(s)" in proc.stdout.read(), proc.poll())
    proc = command(doc, "--wait")
    until(lambda: tab(port, key)["waits"], 20)
    began = time.monotonic()
    ask(port, "api/quit", {})
    proc.wait(30)
    check("after q y it ends at once", proc.returncode == 1 and time.monotonic() - began < 5
          and "just-doc was stopped" in proc.stdout.read(), time.monotonic() - began)


def small_things(tabs):
    doc = SITE / "s.pdf"
    doc.write_bytes(b"%PDF-s")
    tabs.open(doc)

    # the session
    tabs.opened = 12
    session = tabs.session()
    check("the session is a list of tabs, as older versions read it", isinstance(session, list) and all(isinstance(e, dict) for e in session))
    again = jd.Tabs()
    check("the count of opened documents is restored", again.restore(session) == [] and again.opened == 12, again.opened)
    old = jd.Tabs()
    old.restore([{"path": str(doc), "live": False, "focus": True}])
    check("an old session without it is read too", len(old.docs) == 1 and old.opened == 1, old.opened)

    # windows
    sock = window(PORT)
    check("an open window counts", ask(PORT, "api/tabs")[1]["windows"] == 1)
    until(lambda: not tabs.opening > time.monotonic())
    sock.close()
    check("a closed one no longer does, at once", ask(PORT, "api/tabs")[1]["windows"] == 0)

    # a just-doc that is slow
    listing = tabs.listing
    tabs.listing = lambda: (time.sleep(2), listing())[1]
    found = jd.running(doc, PORT)
    check("a just-doc that takes 2 s to answer has its documents open", found and found[1] == jd.tab_key(doc), found)
    del tabs.listing

    # an error in a request
    tabs.session = lambda: 1 / 0
    try:
        code, got, _ = ask(PORT, "api/session")
    except (OSError, http.client.HTTPException) as exc:
        code, got = 0, {"error": repr(exc)}
    del tabs.session
    check("a request that fails answers 500 with the error", code == 500 and "ZeroDivisionError" in got["error"], (code, got))
    logged = (jd.cache_dir() / f"server-{PORT}.log")
    check("and is in the log", logged.exists() and "ZeroDivisionError" in logged.read_text())


try:
    for number in range(PORT, PORT + 3):
        if not jd.port_free(number):
            sys.exit(f"port {number} is in use; set SERVER_PORT")
    here = serve(PORT)
    for test in (lambda: commits(here), shared_state, conversions, lambda: vanishing(here), lambda: machines(here),
                 lambda: waiting(here), lambda: stopping(here), lambda: waking(here), restarted, lambda: small_things(here)):
        try:
            test()
        except Exception as exc:  # noqa: BLE001
            import traceback
            traceback.print_exc()
            check("test run", False, repr(exc))
finally:
    for proc in procs:
        with contextlib.suppress(OSError):
            proc.kill()
    for pid in STATE.glob("pid-*"):
        with contextlib.suppress(OSError):
            os.kill(int(pid.read_text()), signal.SIGTERM)
    shutil.rmtree(TMP, ignore_errors=True)
sys.stdout.flush()
os._exit(1 if failed else 0)
