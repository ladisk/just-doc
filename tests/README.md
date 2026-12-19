# Smoke test

`smoke.mjs` drives the viewer in headless Chromium (DevTools protocol, no npm
packages). It makes a comment with a mouse drag, hands over with Ctrl+Enter
(`--wait`), adds an agent reply, answers it, and checks `n` / `p`, replying and editing a reply with `a`, and `x`.
It also checks that a file type just-doc cannot show is refused, and that a PDF
the window cannot load gives status 1 with the error for the command,
`--read` and `--wait`, shows it in the tab, and goes away when the file is fixed.
That comments are never lost: the server merges the changes of a window into the
file (replies and done marks from outside, the same request twice, a damaged
file); with failing requests the window keeps its list, says that it is not
saved yet, does not hand over, and saves later, also after a reload; a double
press of Ctrl+Enter hands over once. That nothing disturbs typing: a new version of
the file and a document opened by a command wait while a comment is written, a
broken new version leaves the old one shown, and `a` leaves the page as it was (`gb`).
The pages of a PDF, with small PDFs the test writes itself: a rebuild keeps the page, the place on
it, the zoom and the selected comment, also on low pages, where Left and Right go one page;
a build with fewer pages moves no comment and saves nothing; pages of different sizes and turned
pages have their own size, with the text, links, comments and the export in the right place.
`T` switches to the dark theme and back. The jumps between LaTeX source and PDF, with a fake `synctex`:
`--line` goes to the place, also when the PDF is built again at the same moment, and `gs` starts the editor.

Needs Node 22 or newer, `uv`, `pandoc` and Chromium or Chrome. It uses a temp
folder, its own cache, port 8961 and debugging port 9361 (`SMOKE_PORT`,
`SMOKE_CDP_PORT`), and removes everything afterwards.

    node tests/smoke.mjs     # exit code 1 if a check fails

`live.mjs` tests the live pages the same way: `--live` serves the page and its
relative files and nothing outside its folder, `/_lib/` serves Plotly, three.js
and `page.css` with the right content types, the page runs and loads again
(at the same scroll position) when the file changes, and `--hc-terminal`
selects the last document of a terminal and fails cleanly for an unknown one. It also
checks that Plotly follows light and dark, and the answers of a page: fields
filled in, Ctrl+Enter ends `--live --wait`, `--live --read` prints them, also
for a page of the "other machine". The comments of a live page: `a` on selected
text and on a plot, the anchors saved next to the page (the HTML file
untouched), `--live --wait` giving comments and answers, `--live --reply`
showing in the panel, a changed page keeping a comment on its element by id, a
removed element giving a detached comment, and a comment and a reply on the
page of the "other machine". What changed on a live page: a hand-over, an edit of the
text, `m` with its marks, cards and list rows, `a` on a change and on removed text,
`gb`, `gh` and `M` against a commit in a temporary git repository (set `SHOTS` to a
folder to save screenshots). `<jd-scene>`: an STL and a STEP part (`tests/data/`) load,
`a` over the model saves a comment with the part and the point, the marker is drawn, a
click on it selects the comment, `--read` prints the point, and a point out of sight is
brought into view only then. Zoom of a live page (real Ctrl+wheel and keys): a deck's slide
grows around the pointer, `r` and `a` hit where the mouse is, the middle button and the wheel pan,
the card stays in what is seen, the zoom stays on a reload, `Ctrl+0` gives back the exact layout. Zoomed out below 100 %: the deck's slide is drawn smaller, the card stands beside it (not over it, in the window, at its usual size), Ctrl+wheel beside the page zooms, typing, Enter and Esc work in the card, and with no room the card is under its mark; at 100 % the card stands beside a narrow column. The place of a comment: comments
made out of order are listed, and gone through with `n`, in the order of the page, on a page and
in a deck; in a deck an area dragged past the edge of its slide and a pin beside it are on that slide, not on
`<body>` (an older one on `<body>` is detached); an area drawn on a picture is anchored to the picture and stays on it when text is put
above it in its box; comments on a picture stay on it when a picture is put before it or it is
drawn again, and are detached when an older picture takes its place. A PDF of the "other machine" is shown here, its
comments are saved there and Ctrl+Enter ends its `--wait`. Comments on a live page are
not lost either: the same checks with failing requests as in `smoke.mjs`, an older
server that answers without the list, and `a` while another field is open. Nor is typing disturbed: besides
the checks of `smoke.mjs`, the fields filled in stay after a new version and a
reload of the window, a card that is built again keeps its text, caret and the
keyboard, a restarted just-doc does not change the tab, a link to another site
opens outside the page, and a frame that went there does not stop the other tabs. The marks follow
the page: what a script draws late or draws again keeps its mark, a scrolled box and a changed
layout take their marks along, an element taken away is listed as not found until it is back,
nothing is saved by it and an open field is left alone; a long page with 30 comments does not hold up
the window, and one that changes in every frame is read a few times a second only. A picture that cannot be
decoded and a live page whose file is gone give their error in the tab, to the
command and to `--wait` (status 1); the error goes when the file is back.
For `--hc-machine` it starts a second just-doc on port 8963 as the "other
machine" and reaches it through `tests/fake-ssh.py` (named in a config file in
the temp folder), which runs commands and forwards ports on this machine.
It needs Node 22, `uv` and Chromium, uses port 8962 and debugging port 9362
(`LIVE_PORT`, `LIVE_CDP_PORT`), and runs `--hc-terminal` without `hyprctl` on
the PATH, so no real window is raised.

    node tests/live.mjs      # exit code 1 if a check fails

`update.mjs` tests the update of a running just-doc of another version
(`JUST_DOC_BUILD` gives it another build id, and the code of commit `da9d93f`
stands for one older than the version check): the next command restarts it on
the same port with its tabs, terminals, comments and a Ctrl+Enter not taken
yet, and its window loads itself again; with a `--wait` waiting on it, it is
left alone. It uses ports 8964 to 8966 and debugging port 9364
(`UPDATE_PORT`, `UPDATE_CDP_PORT`).

    node tests/update.mjs    # exit code 1 if a check fails

`race.mjs` starts three just-doc commands at the same moment, with no just-doc
running and against one of another version, and checks that there is one
just-doc, one window (a fake browser on the PATH) and every document. With
restored tabs, a fake `hyprctl` "raises" a window that never connects: one is
opened after 6 s. It uses ports 8967, 8977 and 8987 (`RACE_PORT`, plus 10, plus 20).

    node tests/race.mjs      # exit code 1 if a check fails

`labels.mjs` checks the hc labels of a terminal with a fake `hc` on the PATH
that notes its arguments: open gives `live`, `--wait` `waiting`, Ctrl+Enter
`live` again, closing the tab and `q` remove the label; without `hc` the
document still opens. The fake `hc get` answers from files, so the test also
checks waking the assistant (Ctrl+Enter with nobody waiting): the line is sent once
with the right command (a path with a space and a quote, `--live` or not), never
into a plain shell, a gone terminal or without a terminal; it is held while the
assistant works and sent once when that stops, dropped when a `--wait` takes the
hand-over meanwhile or the tab is closed; a failed `hc send` is reported and the
next Ctrl+Enter tries again. And `Q` (`/api/stopwait`): it ends two `--wait`
commands with status 3 and the message (also `--json`), the light and the label
change at once, the comments file is untouched, a `Q` in the gap between two
polls is not lost, and a `Q` does not stop a `--wait` that starts later. It uses
port 8968 (`LABELS_PORT`). The other tests put a fake `hc` on the PATH whose
`hc get` finds no terminal, and none of them inherits the `HC_TERMINAL_ID` of
whoever runs them.

    node tests/labels.mjs    # exit code 1 if a check fails

`groups.mjs` checks the groups of tabs: documents opened from two hc terminals
(`HC_TERMINAL_ID`) in two folders make two groups with the label of the
repository or folder, one chip per group in a top row and no top row for one group; `H` / `L`
stay in the group and wrap, `Alt+Down` / `Alt+Up` change the group while a live
page or a PDF viewer has the focus, a click on a chip too; `--hc-terminal` and
a new document show their group; the last tab closed drops the group; two equal
labels get the terminal id; a group of another machine (through
`tests/fake-ssh.py`) is `work2: thesis`, a `--wait` there lights its tab here,
also with no window open; an update keeps the groups. When that machine does not answer, its tab
says `offline` and keeps its page; a page that failed to load is loaded again when the machine
is back, but not while something is typed. Ports 8981
and 8982, debugging port 9381 (`GROUPS_PORT`, `GROUPS_CDP_PORT`); `SHOTS` is a
folder for screenshots.

    node tests/groups.mjs    # exit code 1 if a check fails

The windows say what became of a Ctrl+Enter that nobody waits for, in `smoke.mjs` (PDF
viewer) and `live.mjs` (live page, and the PDF and the live page of the "other machine"):
the assistant was told, is busy and is told when done, nobody could be told (plain
shell), sending failed; the status line and the light of the tab say the same; `Q` says
that nobody waits, and ends a `--wait` with status 3 (also through the forward).

`life.mjs` checks how just-doc starts, stays and comes back: a command with no
just-doc running returns at once and leaves one in a session of its own; killing
the process group of a `--wait` that started it, or a `SIGHUP`, leaves it
running, and it does not carry the hc marks of the terminal (`HC_SCOPE`,
`OSC7577_TOKEN`); `SIGTERM` ends it; its tabs are kept in `session-<port>.json`, and
`just-doc` without a file starts it again with them (a page whose file is gone
left out), also after `q y`, but not after every tab was closed; an update keeps
the tabs and takes under 3 s; `server-<port>.log` has the start, restart, restore and exit lines and
keeps its last 200; `--read` says once when the guide changed since the terminal
ran `--guide`. Ports 8984 to 8987 (`LIFE_PORT`).

    node tests/life.mjs      # exit code 1 if a check fails

`server.py` (Python, as it runs the server inside its own process) checks the server under
load and with things that break: a git commit that causes slow conversions does not hold up
`/api/tabs`, and a PDF that is not in git is copied at once; the list of tabs is read
while tabs open and close; a conversion is done once for several commands, never seen
half done, and done again for a file saved meanwhile; a file that is missing for a moment
keeps its time, one that stays away is gone after 5 s; `Q` at the level of `Tabs` and the quoting of the line that wakes the assistant; ssh connections that die or never come up
(a comment is still saved, 502 in time, other machines not delayed, `offline` in the list of
tabs, a Ctrl+Enter not sent twice, a dead shared connection left alone); a Ctrl+Enter for a
`--wait` that went away is kept, and a `--wait` goes on over a restart; the count of opened
documents, closed windows, a slow just-doc, and an error in a request. pandoc is a fake
one, and so is ssh: `tests/fake-ssh.py`, whose network is broken by files in the folder
`FAKE_SSH_STATE`. It takes a minute, needs git, and uses ports 8991 to 8993 (`SERVER_PORT`).

    uv run python tests/server.py    # exit code 1 if a check fails

`phone.mjs` checks `_lib/phone-review.js` with a small test server of its own (no just-doc): framed
in a sandbox without `allow-same-origin`, as in the just-chat viewer, selecting text shows the Comment
button, a comment is counted and listed, and Hand over posts the `jd-review` message with the
comments (quote, text around it, remark) and the answers (a pill, a toggle, a text field; no choice
gives `null` and `false`). The script does nothing in a page of its own and in a frame of the same
site. Needs Node 22 or newer and Chromium or Chrome; port 8965 and debugging port 9365
(`PHONE_PORT`, `PHONE_CDP_PORT`).

    node tests/phone.mjs     # exit code 1 if a check fails
