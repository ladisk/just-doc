#!/usr/bin/env python3
"""just-doc -- highlight and comment a PDF in a local window.

Comments are written to ``<name>.comments.json`` next to the PDF, so a script
(or a coding assistant) can read exactly which text each comment refers to.

Usage
-----
    just-doc book.pdf            open the PDF for commenting
    just-doc notes.md            the same for a markdown file (needs pandoc)
    just-doc slides.html         the same for an HTML file (needs Chromium,
                                 Brave or Chrome)
    just-doc other.pdf           while a window is open: a new tab in it
    just-doc                     list the open documents and open the window;
                                 with none running, start just-doc again with
                                 the documents it had
    just-doc page.html --live    show an HTML page as it is, with its scripts
                                 running, and load it again when it changes;
                                 --live with --wait, --read, --reply, --done:
                                 the comments and answers of that page
    just-doc plot.png            a picture (.png .jpg .webp .gif .svg), always
                                 shown live; comments are areas and pins on it
    just-doc page.html --shot p.png
                                 save a picture of the page as it looks live
                                 (--size 1500x900), to check it; opens nothing
    just-doc book.pdf --read     print the comments (with source lines if
                                 book.synctex.gz is next to the PDF)
    just-doc book.pdf --line 120 [--tex ch.tex]
                                 jump to the PDF place of line 120 of the
                                 source (SyncTeX, forward search from an editor)
    just-doc book.pdf --export   write book.commented.pdf with the comments
                                 as ordinary PDF annotations
    just-doc book.pdf --wait     open it, wait for Ctrl+Enter in the window,
                                 then print the comments (exit status 2: the
                                 --timeout passed; 3: the author pressed Q)
    just-doc book.pdf --reply 2 "text"
                                 add a reply to comment 2
    just-doc book.pdf --done 2   mark comment 2 as done
    just-doc --hc-terminal t12   bring the window to the front with the document
                                 that was opened or changed last from the hc
                                 terminal t12 (HC_TERMINAL_ID of the opening shell)
    just-doc --hc-terminal t12 --hc-machine work2
                                 the same for a document (PDF or live page) that
                                 a command on the machine work2 opened there,
                                 shown through ssh
    just-doc --hc-terminal t12 --list
                                 print every document of the terminal, newest
                                 first, one JSON object per line
    just-doc --hc-terminal t12 --doc ID
                                 show that document (an id from --list) instead
                                 of the latest one; also with --hc-machine
    just-doc --guide             print how a coding assistant uses the three
                                 commands above to review a document with you
    just-doc --install-desktop   add just-doc to "Open with" in file managers
                                 (Linux)
"""
import argparse
import base64
import calendar
import contextlib
import fcntl
import functools
import getpass
import hashlib
import html
import http.client
import json
import math
import mimetypes
import queue
import os
import posixpath
import re
import select
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from html.parser import HTMLParser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path, PurePosixPath

WEB = Path(__file__).resolve().parent / "web"
PORT = 8700


def build_id():
    """Return the version of the package and a hash of its code and of the window's files.

    An editable install with new commits gives another id, so a command can tell
    that the running just-doc is another version than itself. JUST_DOC_BUILD
    overrides it (for the tests).
    """
    if os.environ.get("JUST_DOC_BUILD"):
        return os.environ["JUST_DOC_BUILD"]
    try:
        from importlib.metadata import version
        package = version("just-doc")
    except Exception:  # noqa: BLE001
        package = "0"
    h = hashlib.sha1()
    for f in [Path(__file__), *sorted(WEB.glob("*.html")), *sorted(WEB.glob("*.js")),
              WEB / "_lib" / "page.css", WEB / "_lib" / "plotly-theme.js", WEB / "_lib" / "phone-review.js"]:
        try:
            h.update(f.read_bytes())
        except OSError:
            pass
    return f"{package}+{h.hexdigest()[:10]}"


VERSION = build_id()
# what this just-doc can do, for a command that finds an older one it cannot update now (see current)
FEATURES = ["live", "remote", "live-comments", "session"]
MARKDOWN = (".md", ".markdown")
HTML = (".html", ".htm")
# a picture is shown live, on a page of its own that the server makes (picture_page)
PICTURES = (".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg")
# typst rules for the tables of a markdown file: cell text ragged right, the
# header bold, a line above and below, and a long table continued on the next page
TABLE_STYLE = """\
#show table: set par(justify: false)
#show table.cell: set align(left)
#show figure.where(kind: table): set block(breakable: true)
#set table(stroke: (x, y) => if y == 0 { (top: 0.8pt) })
#show table: it => layout(size => {
  let head = it.children.any(c => c.func() == table.header)
  show table.cell.where(y: 0): c => if head { strong(c) } else { c }
  it
  v(0pt, weak: true)
  line(length: measure(it, width: size.width).width, stroke: 0.8pt)
})
"""
# put at the top of an HTML page that is printed: its folder for the links, and
# frames from a timer, as a headless browser on page time draws none
PRINT_HEAD = """<base href="{base}"><script>
window.requestAnimationFrame = f => setTimeout(() => f(performance.now()), 16);
window.cancelAnimationFrame = id => clearTimeout(id);
</script>"""
MERMAID = re.compile(r"^```+ *\{?\.?mermaid\}? *\n(.*?)^```+ *$", re.M | re.S)
WRITING = threading.Lock()   # held while the comments file is read, changed and written back
UNREADABLE = (OSError, ValueError, TypeError, AttributeError, KeyError)   # a comments file that is damaged
GUIDE = """\
just-doc: review a document together with its author

The author reads a PDF, a markdown or an HTML file in the just-doc window and writes
comments on pieces of its text. You answer the comments and fix the source.
Everything goes through these commands; do not edit the .comments.json file.

Which command the author's words ask for:

    "open it as PDF", or no way named    just-doc FILE --wait
        FILE is a .pdf, .md or .html; just-doc makes the PDF of a markdown or
        HTML file itself and shows it again when the source changes. Do not
        make a PDF yourself.
    "open the HTML", "show it live"      just-doc FILE.html --live --wait
        the page as it is, scripts running (see "Showing a page live").
    a picture (PNG, JPG, WebP, GIF, SVG)  just-doc FILE.png --wait
        shown live, alone; its comments are areas or pins (r) on the picture.

Both are commented, answered and closed the same way, with the same keys in
the window. On a machine without a display (over ssh) no window opens there:
the author brings the document to their own machine with their key for it
(in hc: Ctrl+Space f), a PDF as well as a live page. Never serve the files
yourself (no http server, no port) and never send the author a URL instead.

1. Open the document and wait for the comments:

       just-doc FILE --wait

   The command opens the window if needed and blocks until the author presses
   Ctrl+Enter there. It then prints the open comments and ends. If your shell
   limits the run time, add --timeout SECONDS (below the limit) and run the
   command again when it reports that nothing came; a Ctrl+Enter pressed in
   between is kept. Run it in the background if you can.

   Keep a --wait running for as long as the review goes on, and do not end
   your turn without one: an idle session does not notice a Ctrl+Enter, and
   the author waits in vain. If you do not wait, just-doc tries to wake you: when
   the author presses Ctrl+Enter and no --wait listens, it types one line into
   your hc terminal once you are not working, "The author handed over comments
   on NAME in just-doc. Run this, then answer them (just-doc --guide says
   how): just-doc '/full/path' [--live] --wait". Run exactly that command; it
   prints the comments at once. Then answer them as in step 3.

   Exit status 3 ("the author stopped the wait; nothing was handed over"): the
   author pressed Q to end the wait. Do not start the wait again. Carry on
   with what you were doing, or end your turn; the comments stay in the file
   (--read), and the author hands over again with Ctrl+Enter, which wakes you.

   When the window cannot show the document (a broken PDF, a picture that
   cannot be decoded, a page whose file is gone), the command that opened it,
   --wait and --read say "the window cannot show FILE" with the reason, and
   --wait ends with status 1: the author sees only that error. Fix the file
   (the window loads it again by itself) and run the command again. Files of
   other types than PDF, markdown, HTML and pictures are refused at once.

   When a command prints "the guide changed since you read it", run
   just-doc --guide again and follow the new version.

2. Read the comments. Each one looks like this:

       [3] p. 12  chapter.tex:140
           text:    the selected text
           comment: what the author says about it
           reply (NAME): an earlier reply
           reply (author): the author's answer to it

   3 is the number of the comment: it never changes, also when the comments
   move in the document, and the author sees it in the window as #3. p. 12
   is the page, and chapter.tex:140 is the place in the source when it is
   known (for markdown and HTML, and for LaTeX with SyncTeX). "delete:" instead of "text:" means that the author wants this
   text removed. "area:" is a rectangle around a figure, an equation or code.
   "point:" is a spot on the page with no text, such as a place where
   something is missing; it gives the text line just above the spot.
   A comment without words is a plain highlight: ask what is meant.
   "text" is the text as it stands in the document now; when it was changed
   after the comment was written, a line below gives the text as it was.
   A comment can be about a change you made: then a line gives the text as
   it was before your change, and "removed:" stands for text you deleted.

3. Answer every open comment, in the language of the comment, in a sentence
   or two; the list in the window is narrow:

       just-doc FILE --reply 3 "text" --reply 5 "text" --from NAME

   The replies show in the window at once. Ask there when a comment is not
   clear. Do not change the source for a comment that asks a question or that
   you disagree with: reply and wait for the answer.

   When the author only agrees or confirms ("ok", "good", "done", "thanks"),
   there is nothing more to say: mark the comment as done (--done 3), with a
   short reply if one helps. Leave no open comment without either; the window
   shows the author which comments you were shown and left unanswered, and
   --wait marks such a comment with "(shown to you before and not answered)".

4. When a comment asks for a change, change the source file (for LaTeX,
   compile it again). The window loads the new version by itself. Then say
   what you did and mark the comment as done:

       just-doc FILE --reply 3 "what was changed" --done 3 --from NAME

5. Go back to step 1, until the author says that the review is over. Start
   the next --wait only after you answered every comment: the window shows
   your replies as they come, and takes a waiting --wait as the sign that
   your answers are complete.

Other commands: just-doc FILE --read prints all comments, also the ones that
are done or answered; add --json for the full data.
Showing a page live
-------------------

To show the author a plot to zoom or a model to turn, write an HTML file and
run

       just-doc PAGE.html --live

It opens as a tab of the just-doc window with its scripts running, and loads
again by itself whenever you save the file; run the command once. The
command returns at once, also when no just-doc runs yet (it then starts one
in the background); do not put it in the background yourself. On a
machine without a display (over ssh) no window opens: the author sees the
page from their own machine through ssh. Files next to the page can be linked by relative paths.
Name the file after what it shows: the tab shows only the file name, and the
author has several pages open. adc_v12_stack_3d.html, not viewer.html or
index.html; also give the page a <title> that says the same. The same holds
for a PDF or a markdown file.

These are served by just-doc; use them instead of the internet:

    /_lib/page.css                         a small style sheet: a readable text column, light
                                           and dark, tables, and the classes card, grid, stat,
                                           plot (480 px high), view (75 % of the window high),
                                           controls and pair; plots and views use the full width
    /_lib/plotly.min.js                    Plotly 4.1.2, the global Plotly; plots follow light and
                                           dark and the width of the window by themselves
                                           (colours in the layout and config.responsive win)
    /_lib/three/three.module.js            three.js r186 as an ES module
    /_lib/three/addons/OrbitControls.js    also GLTFLoader.js and STLLoader.js
    /_lib/three/touchpad.js                touchpad(controls): two-finger scroll pans, pinch
                                           zooms, shift + scroll turns; a mouse wheel zooms;
                                           use it with every OrbitControls
    /_lib/three/fast.js                    mergeByMaterial(root, {keep}): a model of thousands of
                                           meshes in a few draw calls; sharpWhenStill(renderer,
                                           render): coarse pixels while the view moves
    /_lib/three/scene.js                   <jd-scene>: a viewer of one or more parts (STL, STEP,
                                           GLB) with part list, views and section plane, in
                                           which the author can comment on a point of the
                                           surface; see "A model" below
    /_lib/phone-review.js                  comments and answers on the author's phone, see
                                           "Pages for the phone" below
    /_lib/occt/                            the STEP reader (occt-import-js) that scene.js loads
                                           by itself; a page does not use it

A plot:

    <!doctype html>
    <meta charset="utf-8">
    <title>Frequency response</title>
    <link rel="stylesheet" href="/_lib/page.css">
    <script src="/_lib/plotly.min.js"></script>
    <h1>Frequency response</h1>
    <div id="plot" class="plot"></div>
    <script>
      const f = Array.from({length: 500}, (_, i) => i * 0.2);
      const H = f.map(x => 1 / Math.hypot(1 - (x / 40) ** 2, 0.05 * x / 40));
      Plotly.newPlot('plot', [{x: f, y: H}], {xaxis: {title: {text: 'f [Hz]'}},
        yaxis: {type: 'log', title: {text: '|H|'}}}, {responsive: true});
    </script>

A model (STL, STEP or GLB files, one or several parts): use <jd-scene>. It
has the part list (checkbox, colour, opacity), the views (iso, top, front,
side), a section plane, touchpad navigation, the full width, light and dark,
and the author can comment on a point of the surface (see below). Parts load
in parallel and show as they arrive. The files are next to the page:

    <!doctype html>
    <meta charset="utf-8">
    <title>Bracket</title>
    <link rel="stylesheet" href="/_lib/page.css">
    <script type="module" src="/_lib/three/scene.js"></script>
    <h1>Bracket</h1>
    <jd-scene id="bracket">
      <script type="application/json">
      {"parts": [{"src": "housing.stl"},
                 {"src": "cover.step", "colour": "#e15759", "opacity": 0.7}],
       "units": "mm"}
      </script>
    </jd-scene>
    <p>What the view shows and what to look at.</p>

Give it an id. Config: parts (at least one) with, for each, src (.stl, .step,
.stp or .glb), name (default: the file name), group (a folder in the list),
colour (hex; STEP and GLB colours are used without it), opacity (0 to 1),
visible (false: not loaded until the author shows it), split (STEP only: one
part per solid); units ("mm", shown with the size and the section); height
(pixels; default: the class view of page.css); up ("z" default, or "y"; GLB
files are Y-up); src (a .json file with these keys instead of the script).
The config is read once: save the page to change it. The comments need the
element only; nothing else to do. Write three.js yourself only for what it
cannot do: a scene you build in code (a mesh, a field, a plot in 3D) or an
own animation:

    <!doctype html>
    <meta charset="utf-8">
    <title>Part</title>
    <link rel="stylesheet" href="/_lib/page.css">
    <h1>Torus knot</h1>
    <div class="controls">
      <label><input id="wire" type="checkbox" class="toggle"> wireframe</label>
    </div>
    <div id="view" class="view"></div>
    <script type="module">
      import * as THREE from '/_lib/three/three.module.js';
      import { OrbitControls } from '/_lib/three/addons/OrbitControls.js';
      import { touchpad } from '/_lib/three/touchpad.js';
      const box = document.getElementById('view');
      const renderer = new THREE.WebGLRenderer({antialias: true});
      box.append(renderer.domElement);
      const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
      camera.position.set(3, 2, 4);
      const mesh = new THREE.Mesh(new THREE.TorusKnotGeometry(1, 0.3, 128, 16), new THREE.MeshNormalMaterial());
      scene.add(mesh);
      const controls = new OrbitControls(camera, renderer.domElement);
      // two-finger scroll pans, pinch zooms, shift + scroll turns; a mouse wheel zooms
      touchpad(controls);
      // draw only when something changed: a view that stands still costs nothing
      let queued = false;
      const draw = () => { if (queued) return; queued = true;
        requestAnimationFrame(() => { queued = false; renderer.render(scene, camera); }); };
      controls.addEventListener('change', draw);
      // the view follows the width of the page, which narrows while the comment panel is open
      new ResizeObserver(() => {
        renderer.setSize(box.clientWidth, box.clientHeight);
        camera.aspect = box.clientWidth / box.clientHeight;
        camera.updateProjectionMatrix();
        draw();
      }).observe(box);
      document.getElementById('wire').onchange = e => { mesh.material.wireframe = e.target.checked; draw(); };
    </script>

Layout: decide it for each page. What matters most (a 3D model, a plot)
gets the full width: page.css gives class "plot" and class "view" the full
width of the page and keeps text in a readable column. The page narrows while
the comment panel is open; Plotly follows it by itself, a three.js view with
a ResizeObserver as in the example. Put the sliders, choices and switches of
a plot or a view in a bar above it, <div class="controls">, as a rule; parts
side by side only when each still has enough room: <div class="pair"> (or a
"grid") puts two side by side while each gets 560 px, otherwise one above
the other. A control needs a name only when its value should be handed over
with Ctrl+Enter. Do not enable damping in OrbitControls: the model must stop
when the user lets go. Draw only when something changed, as in the example:
call draw() after each change to the scene. Do not use setAnimationLoop for a
view that stands still: it draws 60 times a second, and a large model (a
PCB, an assembly) keeps the author's machine busy and hot. Use it only while
something moves by itself, and stop it after.

Every 3D view of a part or an assembly has a section: the author must be
able to cut it open. <jd-scene> has one. In your own three.js, add the
same: buttons off, X, Y, Z and a slider for the position, in the controls
bar above the view, with a clipping plane on the renderer:

    // Section: off / X / Y / Z buttons and a position slider in the controls bar
    const plane = new THREE.Plane(new THREE.Vector3(-1, 0, 0), 0);
    function section(axis, at) {  // axis: null (off), 'x', 'y' or 'z'; at: position in model units
      renderer.clippingPlanes = axis ? [plane] : [];
      if (axis) plane.set(new THREE.Vector3(...['x', 'y', 'z'].map(a => a === axis ? -1 : 0)), at);
      draw();
    }

Your own three.js with hundreds of parts or more (CAD, KiCad) is slow, one
draw call per part (<jd-scene> merges the meshes of a part by itself). After
loading, and after measuring and finding parts by name, merge it with
mergeByMaterial, and draw with sharpWhenStill (coarse pixels while the view
moves, sharp when it stops):

    import { mergeByMaterial, sharpWhenStill } from '/_lib/three/fast.js';
    mergeByMaterial(model, { keep: m => moved.has(m) });  // one mesh per material; keep: meshes you still move, pick or recolour
    const draw = sharpWhenStill(renderer, () => renderer.render(scene, camera));  // use draw() as in the example

Look at the page before you show it to the author:

       just-doc PAGE.html --shot /tmp/page.png [--size 900x900]

saves a picture of it as it looks live (opening nothing); read the picture
and fix what is squeezed, cut off or empty. Where no browser can start (a
container), it says so; then check the layout in the HTML.

To ask the author something on a page, use form fields with a name: radios in
<fieldset class="choice"> show as pills, a checkbox with class="toggle" as a
switch. The author chooses, can change the choice, and presses Ctrl+Enter:

    <!doctype html>
    <meta charset="utf-8">
    <title>Mount</title>
    <link rel="stylesheet" href="/_lib/page.css">
    <h1>Which mount?</h1>
    <fieldset class="choice"><legend>Variant</legend>
      <label><input type="radio" name="variant" value="A"> A: four bolts</label>
      <label><input type="radio" name="variant" value="B"> B: clamp</label>
      <label><input type="radio" name="variant" value="C"> C: glued</label>
    </fieldset>
    <p><label><input type="checkbox" class="toggle" name="damping"> add rubber damping</label></p>
    <p><label>Notes<br><textarea name="notes"></textarea></label></p>
    <p class="muted">Press Ctrl+Enter when you are done.</p>

Then

       just-doc PAGE.html --live --wait

waits for that Ctrl+Enter (opening the page if needed) and prints the answers
(see below); just-doc PAGE.html --live --read prints the last ones again.

A single checkbox gives true or false, checkboxes with the same name a list of
the checked values, radios the chosen value or null, a select with multiple a
list. Buttons count for nothing.

Pages for the phone: when you send a page to the author's phone with a line
"Send to phone: /path/page.html" (just-chat), add

    <script src="/_lib/phone-review.js"></script>

to it. On the phone the author selects text and taps Comment, fills in the
fields, and taps Hand over. The comments and the answers come back to you as a
chat message, not through --wait. The script does nothing in a browser or in the
just-doc window.

The author can also comment on a live page, as on a PDF: on selected text, or
on the element under the mouse. On a <jd-scene> the author points at the model
and a comment is pinned to that point of its surface: the numbered marker
stays on the model while it turns, and selecting the comment turns the view
to it only when the point is out of sight. Give sections, figures, plots and
models an id, and where it helps data-src="FILE:LINE" for the code that makes
them; a comment is anchored to the nearest element with an id (or data-src),
so it stays in place when you change the page. Keep these ids when you change
the page: an element that replaces one with comments gets the same id. When
an id has to change, add data-jd-was="old-id" to the element where its
comments belong now (several old ids separated by spaces); just-doc looks for
it when the old id is gone. Do not add empty elements for this: an area or a
pin is placed relative to the box of the element. Without --json, --wait and --read print the
open comments, then the answers:

       [2] #fig-psd  plots.py:120
           element: <the text inside the element, if any>
           comment: what the author says about it

       [4] #bracket  part: housing  at (12.3, 4.5, 8) mm
           surface: a point on the surface of a 3D model, normal (0, 0, 1)
           comment: this edge is too sharp

       answers (round 1, 2026-11-25T10:31:07.512Z):
       {"variant": "B", "damping": true, "notes": "clamp must not scratch"}

"text:" instead of "element:" is a selected text. "area:" is a part of the
element the author drew a frame round (key r), "pin:" a point the author
clicked in it: "from (10%, 20%) to (60%, 80%) of its box" or "at (30%, 50%)"
are fractions of the width and height of the element's box, from its top-left
corner, a little below 0% or above 100% where an area goes past it (--json: anchor.rect = [x0, y0, x1, y1] and anchor.at = [x, y]). Look at
what the page shows there: the part of a figure, a plot or a slide. A line with "part: ... at (x, y, z)"
is a point on the surface of the model in the <jd-scene> with that id: the part
by its name in the list and the point in the units of the model files (the
unit is the one in the config); "normal" is the direction the surface faces.
With --json it is anchor.scene = {part, point, normal, units}. A comment marked
"(detached ...)" is on an element that is no longer in the page. A comment can
be about a change you made to the page: a line "(a comment on a change: before
it, the text was: ...)" gives the text as it was, and "removed:" stands for
text you deleted (it is the text as it was). With --json
the output is {"comments": [...], "answers": {"round", "at", "answers"} or
null}; each comment has its anchor: id, src (data-src), selector and quote.
Answer and close comments as in steps 3 and 4, with --live:

       just-doc PAGE.html --live --reply 2 "text" --done 2 --from NAME

The rules of --wait above hold here too: keep one running while the author
works on the page.

A deck of slides (one shown at a time, the others display: none): when the
author picks a comment on another slide, just-doc shows that slide. Define
window.jdReveal = el => { ... } in the deck to show the slide that holds el;
without it just-doc sets the address to #N (N: the slide, counted from 1, or
data-i + 1) and the deck must follow the hashchange event. Change slides
with keys only (arrows, Page Up / Page Down, space), never on a click: clicks
are for selecting text and comments.
"""
BROWSERS = ("chromium", "brave", "google-chrome-stable", "google-chrome", "chromium-browser")


def comments_path(doc, live=False):
    """Return the path of the comments file that belongs to ``doc``; ``live``: to it as a live page.

    The comments of a live page are kept apart from those of its PDF, as they are anchored
    to elements of the page and not to places on PDF pages.
    """
    return doc.with_suffix(".live.comments.json" if live else ".comments.json")


def answers_path(doc):
    """Return the path of the file with the answers of the live page ``doc``."""
    return doc.with_suffix(".answers.json")


def load_answers(doc):
    try:
        return json.loads(answers_path(doc).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"source": doc.name, "rounds": []}


def live_rounds(doc):
    """Return the times of the Ctrl+Enter presses in the live page ``doc``, one per round, in seconds since 1970."""
    out = []
    for r in load_answers(doc)["rounds"]:
        try:
            out.append(calendar.timegm(time.strptime(r["at"][:19], "%Y-%m-%dT%H:%M:%S")) + int(r["at"][20:23]) / 1000)
        except (KeyError, ValueError):
            pass
    return out


def save_answers(doc, answers):
    """Add the fields of the live page ``doc`` at a Ctrl+Enter as a new round; return its number."""
    with WRITING:
        data = load_answers(doc)
        data["source"] = doc.name
        data["rounds"].append({"round": len(data["rounds"]) + 1, "at": now_stamp(), "answers": answers})
        tmp = answers_path(doc).with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, answers_path(doc))
        return len(data["rounds"])


def load_comments(doc, live=False):
    path = comments_path(doc, live)
    if path.exists():
        data = json.loads(path.read_text(encoding="utf-8"))
        numbered(data.setdefault("annots", []))
        return data
    return {"annots": []}


def numbered(annots):
    """Give each comment without a number ``n`` the next free one, in the order they were written.

    The number stays with the comment: the window shows it, --wait prints it and
    --reply takes it, also after the comments have moved in the document.
    """
    top = max((a["n"] for a in annots if isinstance(a.get("n"), int)), default=0)
    for a in sorted((a for a in annots if not isinstance(a.get("n"), int)), key=lambda a: stamp_key(a.get("created"))):
        top += 1
        a["n"] = top


def save_comments(doc, annots, live=False):
    out = {"source": doc.name, "annots": annots}
    tmp = comments_path(doc, live).with_suffix(".json.tmp")
    tmp.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, comments_path(doc, live))


def find_comment(doc, annots, ref, live=False):
    """Return the comment ``ref``: its number ``n`` or its id."""
    for a in annots:
        if a.get("id") == ref or (ref.isdigit() and a.get("n") == int(ref)):
            return a
    raise RuntimeError(f"no comment {ref} in {comments_path(doc, live).name}")


def now_stamp():
    """Return the current UTC time as ``YYYY-MM-DDTHH:MM:SS.mmmZ``, as the window writes it."""
    t = time.time()
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(t)) + f".{int(t % 1 * 1000):03d}Z"


def stamp_key(stamp):
    """Return a sort key for a time stamp with or without milliseconds.

    A missing or unreadable stamp sorts first.
    """
    try:
        m = re.fullmatch(r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?Z?", stamp)
        return (time.strptime(m.group(1), "%Y-%m-%dT%H:%M:%S"), int((m.group(2) or "0")[:3].ljust(3, "0")))
    except (TypeError, AttributeError, ValueError):
        return (time.gmtime(0), -1)


def answer(doc, ref, text, name, live=False):
    """Add a reply to the comment ``ref``; without a text mark the comment as done."""
    with WRITING:
        annots = load_comments(doc, live)["annots"]
        a = find_comment(doc, annots, ref, live)
        if text is None:
            a["done"] = True
            a["done_at"] = now_stamp()
        else:
            a.setdefault("replies", []).append(
                {"from": name, "text": text, "at": now_stamp()})
        save_comments(doc, annots, live)


def spoke_at(a):
    """Return when the author last said something on a comment: its creation or their last reply."""
    return max([a.get("created")] + [r.get("at") for r in a.get("replies", []) if not r.get("from")], key=stamp_key)


def mark_seen(doc, live=False):
    """Note on each open comment that a --wait shows it to the assistant now."""
    with WRITING:
        annots = load_comments(doc, live)["annots"]
        now = now_stamp()
        for a in annots:
            if is_open(a):
                a.setdefault("seen", []).append(now)
        save_comments(doc, annots, live)


def keep_replies(doc, annots, live=False):
    """Put the replies and done marks that are in the file but not in ``annots`` back in.

    The window sends the whole list after each change; a reply that was added
    from outside a moment before is not in it yet.
    """
    old = {a.get("id"): a for a in load_comments(doc, live)["annots"]}
    for a in annots:
        was = old.get(a.get("id"), {})
        # a window that was opened before the comments had numbers
        if "n" not in a and "n" in was:
            a["n"] = was["n"]
        missing = [r for r in was.get("replies", []) if r not in a.get("replies", [])]
        if missing:
            a["replies"] = sorted(a.get("replies", []) + missing, key=lambda r: stamp_key(r.get("at")))
        # a --wait that showed the comment to the assistant a moment ago
        if len(was.get("seen", [])) > len(a.get("seen", [])):
            a["seen"] = was["seen"]
        # the window sets done to false when the author answers a comment that was done
        if was.get("done") and "done" not in a:
            a["done"] = True
            if "done_at" in was:
                a["done_at"] = was["done_at"]


def merge_comments(doc, obj, live=False):
    """Put what a window changed into the comments on disk and return the merged list.

    ``obj["changed"]`` are the comments it added or changed and ``obj["deleted"]`` the ids of the
    ones it removed. ``obj["edits"]`` says for the id of each changed one what was changed:
    ``fields``, ``replies`` (the ``at`` of the author's replies that were added, changed or
    removed) and ``fresh``, true when the comment is new. Everything else stays as it is on
    disk, as the window may not know of it yet. The same request again changes nothing.
    """
    annots = load_comments(doc, live)["annots"]
    before, known = json.dumps(annots), {a.get("id"): a for a in annots}
    for new in obj["changed"]:
        was, own = known.get(new["id"]), {r.get("at"): r for r in new.get("replies", []) if not r.get("from")}
        edit = (obj.get("edits") or {}).get(new["id"]) or {"fresh": True, "fields": list(new), "replies": list(own)}
        if was is None:
            # deleted elsewhere: it comes back for what the author wrote, not because it was moved
            if edit["fresh"] or edit["replies"] or {"comment", "done"} & set(edit["fields"]):
                if any(a.get("n") == new.get("n") for a in annots):
                    new.pop("n", None)
                annots.append(new)
            continue
        for k in set(edit["fields"]) - {"id", "n", "seen", "replies"}:
            if k in new:
                was[k] = new[k]
            else:
                was.pop(k, None)
        if edit["replies"]:
            replies = was.get("replies", [])
            # a new reply opens the comment, also when the window did not know that it is done
            if was.get("done") and "done" not in edit["fields"] and set(own) & set(edit["replies"]) - {r.get("at") for r in replies}:
                was["done"] = False
                was.pop("done_at", None)
            kept = [r for r in replies if r.get("from") or r.get("at") not in edit["replies"]]
            was["replies"] = sorted(kept + [own[at] for at in edit["replies"] if at in own], key=lambda r: stamp_key(r.get("at")))
    deleted = set(obj.get("deleted") or [])
    annots = [a for a in annots if a.get("id") not in deleted]
    numbered(annots)
    if json.dumps(annots) != before:
        save_comments(doc, annots, live)
    return annots


def cache_dir():
    path = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache") / "just-doc"
    path.mkdir(parents=True, exist_ok=True)
    return path


@contextlib.contextmanager
def replacing(out):
    """Give a temporary path in the folder of ``out`` to write to; the file takes the place of ``out`` at the end.

    So whoever reads ``out`` gets the old file or the new one, never half of one. After
    an error, or with nothing written, ``out`` stays as it was.
    """
    tmp = out.with_name(f"{out.stem}.{os.getpid()}-{threading.get_ident()}.tmp{out.suffix}")
    try:
        yield tmp
        if tmp.exists():
            os.replace(tmp, out)
    finally:
        tmp.unlink(missing_ok=True)


def keep_copy(src, out):
    """Copy the file ``src`` to ``out`` in the cache folder (see replacing)."""
    with replacing(out) as tmp:
        shutil.copyfile(src, tmp)


def keep_text(out, text):
    """Write ``text`` to ``out`` in the cache folder (see replacing)."""
    with replacing(out) as tmp:
        tmp.write_text(text, encoding="utf-8")


@contextlib.contextmanager
def making(out):
    """Hold the lock of making the file ``out`` of the cache folder, across threads and processes.

    The second one waits here and then finds the file of the first. The lock belongs to the
    opened file, so two threads of one process exclude each other too.
    """
    with open(out.with_suffix(".lock"), "w") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        yield


LOG_LINES = 200


def log(port, text):
    """Add one line to ``cache_dir()/server-<port>.log``: start, restart, resume and exit of a just-doc.

    The file keeps its last LOG_LINES lines. A failure to write it is ignored.
    """
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')} pid {os.getpid()} {text}".replace("\n", " ") + "\n"
    try:
        with open(cache_dir() / f"server-{port or PORT}.log", "a+", encoding="utf-8") as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            f.write(line)
            f.flush()
            f.seek(0)
            lines = f.readlines()
            if len(lines) > LOG_LINES:
                f.seek(0)
                f.truncate()
                f.writelines(lines[-LOG_LINES:])
    except OSError:
        pass


def session_path(port):
    """The file with the tabs of the just-doc of ``port``, kept while it runs and after it stopped."""
    return cache_dir() / f"session-{port or PORT}.json"


def save_session(port, session):
    """Write the tabs ``session`` (see Tabs.session) to session_path, atomically."""
    path = session_path(port)
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(session, f, ensure_ascii=False)
        os.replace(tmp, path)
    except OSError:
        with contextlib.suppress(OSError):
            os.unlink(tmp)


def load_session(port):
    """Return the tabs saved by save_session for ``port``, or []."""
    try:
        session = json.loads(session_path(port).read_text(encoding="utf-8"))
        return session if isinstance(session, list) else []
    except (OSError, ValueError):
        return []


def draw_diagrams(text):
    """Replace the mermaid blocks of a markdown ``text`` with pictures.

    Each diagram is drawn once with mmdc (mermaid-cli) and kept in the cache
    folder under a name made from its content. Without mmdc, and for a
    diagram with an error, the block stays as it is and shows as code.
    """
    if not shutil.which("mmdc"):
        return text

    def picture(match):
        code = match.group(1)
        out = cache_dir() / ("mermaid-" + hashlib.sha1(code.encode()).hexdigest()[:16] + ".pdf")
        if not out.exists():
            with replacing(out) as tmp:
                src = tmp.with_suffix(".mmd")
                src.write_text(code, encoding="utf-8")
                res = subprocess.run(["mmdc", "-i", str(src), "-o", str(tmp), "--pdfFit"], capture_output=True)
                src.unlink()
                if res.returncode:
                    tmp.unlink(missing_ok=True)
            if not out.exists():
                return match.group(0)
        return f"![]({out})\n"

    return MERMAID.sub(picture, text)


def is_converted(doc):
    """Whether ``doc`` is a source that is converted to a PDF (markdown or HTML)."""
    return doc.suffix.lower() in MARKDOWN + HTML


def shown_pdf(doc):
    """Return the PDF that is shown for ``doc``.

    A PDF is shown as it is. A markdown or an HTML file is converted into a
    PDF in the cache folder, again whenever the file or this code changed: a
    note next to the PDF says which state of both it was made from.
    """
    if not is_converted(doc):
        return doc
    out = kept(doc, "shown")
    note = out.with_suffix(".id")

    def state():
        file = doc.stat()
        return f"{file.st_mtime_ns} {file.st_size} {Path(__file__).stat().st_mtime_ns}"

    def made_from():
        return note.read_text() if note.exists() and out.exists() else None

    if made_from() != state():
        with making(out):
            # taken before the file is read: saved again during the conversion, it is converted again
            now = state()
            if made_from() != now:
                convert(doc, None, out)
                keep_text(note, now)
    return out


def convert(doc, text, out):
    """Write ``doc`` as a PDF to ``out``; ``text`` is its content, or None for the file as it is."""
    with replacing(out) as tmp:
        write_pdf(doc, text, tmp)


def write_pdf(doc, text, out):
    """Write the PDF of convert to ``out``, with pandoc or a headless browser."""
    if doc.suffix.lower() in HTML:
        print_html(doc, text, out)
        return
    if not shutil.which("pandoc"):
        raise RuntimeError("a markdown file needs pandoc (https://pandoc.org) to be installed")
    if text is None:
        text = doc.read_text(encoding="utf-8")
    # headings get the ids GitHub gives them, so the #links written for GitHub find their target
    cmd = ["pandoc", "--from=markdown+gfm_auto_identifiers", "-o", str(out)]
    if shutil.which("typst"):
        # a wide --columns lets typst size the table columns to their text
        cmd += ["--pdf-engine=typst", "--columns=10000", "-V", "header-includes=" + TABLE_STYLE]
    res = subprocess.run(cmd, cwd=doc.parent, input=draw_diagrams(text), capture_output=True, text=True,
                         encoding="utf-8")
    if res.returncode:
        raise RuntimeError(f"pandoc could not convert {doc.name}:\n{res.stderr.strip()}")


def print_html(doc, text, out):
    """Print the HTML file ``doc`` to the PDF ``out`` with a headless browser.

    The page sets the paper size and the page breaks with its print rules
    (``@page``); a reveal.js deck gets one slide per page through
    ``?print-pdf``. Scripts run for up to ten seconds of page time first.
    ``text`` is printed in place of the file, or the file itself when it is
    None. A copy in a temporary folder is printed, with its pictures and
    styles taken from the folder of ``doc``.
    """
    exe = next((shutil.which(name) for name in BROWSERS if shutil.which(name)), None)
    if exe is None:
        raise RuntimeError("an HTML file needs Chromium, Brave or Chrome to be installed")
    if text is None:
        text = doc.read_text(encoding="utf-8")
    at = re.search(r"<head[^>]*>", text, re.I) or re.search(r"<!doctype[^>]*>", text, re.I)
    at = at.end() if at else 0
    text = text[:at] + PRINT_HEAD.format(base=doc.parent.as_uri() + "/") + text[at:]
    with tempfile.TemporaryDirectory(prefix="just-doc-") as tmp:
        page = Path(tmp) / doc.name
        page.write_text(text, encoding="utf-8")
        # an own profile, so a browser window that is open does not take the job over
        cmd = [exe, "--headless", "--disable-gpu", f"--user-data-dir={tmp}/profile", "--no-pdf-header-footer",
               "--virtual-time-budget=10000", f"--print-to-pdf={out}", page.as_uri() + "?print-pdf"]
        try:
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
        except subprocess.TimeoutExpired:
            raise RuntimeError(f"{Path(exe).name} did not finish printing {doc.name}") from None
    if res.returncode or not out.exists():
        raise RuntimeError(f"{Path(exe).name} could not print {doc.name}:\n{res.stderr.strip()}")


def shot(doc, out, size="1500x900"):
    """Save a picture of the HTML page ``doc`` as it looks live, ``size`` (WIDTHxHEIGHT) pixels, to ``out``.

    The page is served by a just-doc of its own, inside this command, so that
    /_lib/ works and nothing is opened in the window; a headless browser draws
    it, with its scripts, and waits until it is still (network idle and timers
    run, up to eight seconds of page time). WebGL runs in software.
    """
    m = re.fullmatch(r"(\d+)[x,](\d+)", size)
    if not m:
        raise RuntimeError(f"--size takes WIDTHxHEIGHT, such as 1500x900, not {size!r}")
    no_browser = "no browser to take a screenshot here; check the layout in the HTML"
    exe = next((shutil.which(name) for name in BROWSERS if shutil.which(name)), None)
    if exe is None:
        fail(no_browser)
    tabs = Tabs()
    tabs.open(doc, live=True)
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(tabs))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_address[1]}/live/{tabs.focus}/{urllib.parse.quote(doc.name)}"
    out = Path(out).resolve()
    out.unlink(missing_ok=True)
    try:
        with tempfile.TemporaryDirectory(prefix="just-doc-shot-") as tmp:
            # an own profile, so a browser window that is open does not take the job over
            cmd = [exe, "--headless", f"--user-data-dir={tmp}/profile", "--hide-scrollbars", "--use-angle=swiftshader",
                   "--enable-unsafe-swiftshader", f"--window-size={m[1]},{m[2]}", "--virtual-time-budget=8000",
                   f"--screenshot={out}", url]
            try:
                res = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
            except subprocess.TimeoutExpired:
                fail(no_browser)
    finally:
        server.shutdown()
        server.server_close()
    if res.returncode or not out.exists() or not out.stat().st_size:
        fail(no_browser)
    print(f"{doc.name}: {m[1]}x{m[2]} -> {out}")


def kept(doc, what):
    """Return the path in the cache folder of a PDF that is kept for ``doc``.

    ``what`` is "shown" (a markdown or an HTML file as a PDF), "handed" (the PDF at the
    last Ctrl+Enter), "commit" (the PDF at the last commit) or "round3" (the
    PDF at the third Ctrl+Enter).
    """
    name = hashlib.sha1(str(doc).encode()).hexdigest()[:16]
    return cache_dir() / (name + (".pdf" if what == "shown" else f".{what}.pdf"))


def kept_live(doc, what):
    """Return the path in the cache folder of what is kept for the live page ``doc``.

    ``what`` is "round3.html" (the page file at the third Ctrl+Enter) or "round3.txt"
    (the words of the page as the window showed them then, for "what changed").
    """
    name = hashlib.sha1((str(doc) + "\0live").encode()).hexdigest()[:16]
    return cache_dir() / f"{name}.{what}"


def cannot_show(doc):
    """Return why just-doc cannot show the file ``doc``, or None when it can.

    It shows a PDF (also one without the .pdf ending), a markdown or an HTML file and
    the pictures of PICTURES.
    """
    doc = Path(doc)
    if doc.suffix.lower() in (".pdf",) + MARKDOWN + HTML + PICTURES:
        return None
    try:
        with open(doc, "rb") as f:
            if f.read(5) == b"%PDF-":
                return None
    except OSError:
        pass
    return (f"just-doc cannot show {doc.name}: it shows a PDF, a markdown file (.md), an HTML file "
            f"(.html) or a picture ({' '.join(PICTURES)})")


def tab_key(doc, live=False):
    """Return the id of the tab of ``doc`` (``live``: as a live page) in a just-doc: see Tabs.open."""
    return hashlib.sha1((str(doc) + ("\0live" if live else "")).encode()).hexdigest()[:10]


def is_picture(doc):
    """Whether ``doc`` is a picture (shown live on a page of its own)."""
    return Path(doc).suffix.lower() in PICTURES


def picture_page(name, src):
    """Return the page that shows the picture ``name`` (from the URL ``src``), fitted to the window.

    + / - (or =) and Ctrl+wheel zoom, 0 fits it again; zoomed, the wheel scrolls and the middle
    button or Space with a drag pans (a plain drag stays free for r). The zoom of the tab is kept
    when the picture is loaded again.
    """
    return (f"""<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>{html.escape(name)}</title>
<style>""" + PICTURE_CSS + f"""</style></head>
<body><img id="image" src="{html.escape(src, quote=True)}" alt="{html.escape(name, quote=True)}">
<script>""" + PICTURE_JS + """</script></body></html>
""").encode()


def error_page(name, error):
    """Return the page a tab shows when its document ``name`` cannot be shown: the ``error``."""
    return (f"""<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>{html.escape(name)} – not shown</title>
<style>body {{ font: 15px/1.5 system-ui, sans-serif; margin: 3em; color: #b3261e; }} pre {{ white-space: pre-wrap; color: inherit; }}</style>
</head><body><h2>{html.escape(name)} cannot be shown</h2><pre>{html.escape(error)}</pre></body></html>
""").encode()


# the page of a picture: fitted (html.fit) or zoomed, with scrollbars thin and dark
PICTURE_CSS = """
html { background: #2b2d31; scrollbar-width: thin; scrollbar-color: #55595f #2b2d31; }
html, body { margin: 0; }
html { height: 100%; }
html.fit, html.fit body { overflow: hidden; }
html.fit body { height: 100%; width: auto; }
body { display: grid; place-items: center; min-width: 100%; min-height: 100%; width: max-content; }
html.fit #image { max-width: 100vw; max-height: 100vh; }
#image { display: block; object-fit: contain; }
html.pan, html.pan * { cursor: grab !important; }
"""

# zoom by the same step as the PDF viewer (1.15 a key, the same wheel speed), around the pointer
# or, for a key, the middle of the window
PICTURE_JS = """
(() => {
  const img = document.getElementById('image'), root = document.documentElement, key = 'jd-zoom:' + location.pathname;
  let zoom = null, space = false, pan = null;
  root.classList.add('fit');
  const fitScale = () => Math.min(1, innerWidth / (img.naturalWidth || 1), innerHeight / (img.naturalHeight || 1));
  const keep = () => { try { sessionStorage.setItem(key, JSON.stringify(zoom && { zoom, at: centre() })); } catch {} };
  // the point of the picture (fractions) in the middle of the window
  const centre = () => { const r = img.getBoundingClientRect(); return [(innerWidth / 2 - r.left) / r.width, (innerHeight / 2 - r.top) / r.height]; };
  function set(z, x = innerWidth / 2, y = innerHeight / 2, at = null) {
    const r = img.getBoundingClientRect(), fx = at ? at[0] : (x - r.left) / r.width, fy = at ? at[1] : (y - r.top) / r.height;
    zoom = z === null ? null : Math.min(32, Math.max(0.05, z));
    root.classList.toggle('fit', zoom === null);
    img.style.width = zoom === null ? '' : img.naturalWidth * zoom + 'px';
    img.style.height = zoom === null ? '' : img.naturalHeight * zoom + 'px';
    if (zoom === null) scrollTo(0, 0);
    else {
      // the same point of the picture under the pointer (or in the middle) as before
      const n = img.getBoundingClientRect();
      scrollBy(n.left + fx * n.width - x, n.top + fy * n.height - y);
    }
    keep();
    dispatchEvent(new Event('jd-view'));
  }
  const by = (f, x, y) => set((zoom ?? fitScale()) * f, x, y);
  addEventListener('keydown', e => {
    if (e.altKey || e.metaKey || e.target.closest?.('textarea, input, select, [contenteditable]')) return;
    const k = e.key;
    if (k === '+' || k === '=') by(1.15);
    else if (k === '-') by(1 / 1.15);
    else if (k === '0') set(null);
    else if (k === ' ' && !e.ctrlKey) { space = true; root.classList.add('pan'); }
    else return;
    e.preventDefault();
  });
  addEventListener('keyup', e => { if (e.key === ' ') { space = false; root.classList.remove('pan'); } });
  addEventListener('blur', () => { space = false; root.classList.remove('pan'); });
  addEventListener('wheel', e => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    by(Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY);
  }, { passive: false });
  addEventListener('mousedown', e => {
    if (e.button !== 1 && !(e.button === 0 && space)) return;
    e.preventDefault();
    pan = [e.clientX, e.clientY];
  });
  addEventListener('mousemove', e => {
    if (!pan) return;
    scrollBy(pan[0] - e.clientX, pan[1] - e.clientY);
    pan = [e.clientX, e.clientY];
  });
  addEventListener('mouseup', () => { if (pan) { pan = null; keep(); } });
  addEventListener('scroll', () => { if (zoom !== null) keep(); });
  addEventListener('resize', () => { if (zoom === null) dispatchEvent(new Event('jd-view')); });
  // the zoom of this tab before the picture was loaded again
  const back = () => {
    let was = null;
    try { was = JSON.parse(sessionStorage.getItem(key)); } catch {}
    if (was?.zoom) set(was.zoom, innerWidth / 2, innerHeight / 2, was.at);
  };
  if (img.complete) back(); else img.addEventListener('load', back, { once: true });
  // tell just-doc whether the picture shows (only the page of the picture itself, not an earlier
  // version of it): a picture that cannot be decoded is an error that --wait and --read print
  const report = error => {
    if (!/[?&]raw=/.test(img.getAttribute('src') || '')) return;
    const id = location.pathname.split('/').slice(-2)[0];
    fetch('../../api/load?d=' + encodeURIComponent(id), { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error }) }).catch(() => {});
  };
  const broken = () => {
    const note = document.createElement('div');
    note.id = 'jd-error';
    note.style.cssText = 'color:#ffb4ab;font:15px/1.5 system-ui,sans-serif;padding:3em';
    note.textContent = img.alt + ' cannot be shown: the picture cannot be decoded';
    img.replaceWith(note);
    report('the picture cannot be decoded: ' + img.alt);
  };
  img.decode().then(() => report(null), () => { if (!img.naturalWidth) broken(); });
})();
"""


def keep_live_round(doc, number, text):
    """Keep the live page ``doc`` and its ``text`` as they are at the Ctrl+Enter that started round ``number``."""
    keep_copy(doc, kept_live(doc, f"round{number}.html"))
    keep_text(kept_live(doc, f"round{number}.txt"), text or "")


def rounds(doc):
    """Return the times of the Ctrl+Enter presses in ``doc``, one per round, oldest first."""
    note = kept(doc, "handed").with_suffix(".rounds.json")
    try:
        return json.loads(note.read_text())
    except (OSError, ValueError):
        # a hand-over from before rounds were kept is the first round
        old = kept(doc, "handed")
        if not old.exists():
            return []
        keep_copy(old, kept(doc, "round1"))
        keep_text(note, json.dumps([old.stat().st_mtime]))
        return [old.stat().st_mtime]


def new_round(doc):
    """Keep the document as it is at a Ctrl+Enter: the start of a new round."""
    shown, handed = shown_pdf(doc), kept(doc, "handed")
    with making(handed):
        times = rounds(doc) + [time.time()]
        keep_copy(shown, handed)
        keep_copy(handed, kept(doc, f"round{len(times)}"))
        keep_text(handed.with_suffix(".rounds.json"), json.dumps(times))


def git(doc, *args):
    """Run git in the folder of ``doc``; return its output, or None when it fails."""
    try:
        res = subprocess.run(["git", "-C", str(doc.parent), *args], capture_output=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return None if res.returncode else res.stdout


def head_log(doc):
    """Return the file of the repository of ``doc`` that changes with every commit, or None."""
    out = git(doc, "rev-parse", "--absolute-git-dir")
    return Path(out.decode().strip()) / "logs" / "HEAD" if out else None


def commit_pdf(doc, log, now=False):
    """Return the PDF of ``doc`` as it was at the last commit, or None when it is not known.

    A file that is in git is taken from there. A PDF that is not, because it
    is built from a source, is copied when a commit is made while it is open
    (``now``) and when it is older than the last commit; ``log`` is the file
    from ``head_log``.
    """
    out, note = kept(doc, "commit"), kept(doc, "commit").with_suffix(".id")
    try:
        with making(out):
            was = note.read_text() if note.exists() and out.exists() else ""
            blob = git(doc, "rev-parse", "-q", "--verify", "HEAD:./" + doc.name)
            if blob:
                mark = blob.decode().strip()
                if was != mark:
                    data = git(doc, "show", "HEAD:./" + doc.name)
                    if data is None:
                        return None
                    if is_converted(doc):
                        convert(doc, data.decode("utf-8"), out)
                    else:
                        with replacing(out) as tmp:
                            tmp.write_bytes(data)
                    keep_text(note, mark)
                return out
            if log is None or not log.exists() or is_converted(doc):
                return None
            mark = f"commit at {log.stat().st_mtime}"
            if was != mark:
                if not now and doc.stat().st_mtime > log.stat().st_mtime:
                    # changed after the commit, and its state at the commit was not seen
                    out.unlink(missing_ok=True)
                    return None
                keep_copy(doc, out)
                keep_text(note, mark)
            return out
    except (OSError, RuntimeError, UnicodeDecodeError):
        return None


def export_path(doc):
    """Return the path of the exported PDF that carries the comments."""
    return doc.with_suffix(".commented.pdf")


def on_page(page, x, y):
    """Return where a stored position is in the coordinates of a PDF page.

    Positions are measured from the top-left corner of the page as it is shown; PDF counts from
    the bottom-left corner of the page before it is turned (/Rotate).
    """
    box = page.cropbox
    left, bottom, right, top = (float(v) for v in (box.left, box.bottom, box.right, box.top))
    return {0: (left + x, top - y), 90: (left + y, bottom + x),
            180: (right - x, bottom + y), 270: (right - y, top - x)}[page.rotation % 360]


def export(doc):
    """Write a copy of ``doc`` with the comments as standard PDF highlights.

    The original PDF is not changed. Returns the output path and the number
    of annotations written.
    """
    try:
        from pypdf import PdfReader, PdfWriter
        from pypdf.annotations import Highlight, Rectangle, Text
        from pypdf.generic import ArrayObject, FloatObject, NameObject, TextStringObject
    except ImportError as exc:
        raise RuntimeError("export needs the pypdf package (it comes with 'uv tool install')") from exc

    writer = PdfWriter(clone_from=PdfReader(str(shown_pdf(doc))))
    author = TextStringObject(getpass.getuser())
    count = 0
    for a in load_comments(doc)["annots"]:
        by_page = {}
        for r in a["rects"]:
            by_page.setdefault(r["p"], []).append(r)
        # a comment on a page that the document does not have now: a note at the top of the last page
        gone = max(by_page) > len(writer.pages)
        if gone:
            by_page = {len(writer.pages): [{"x": 20, "y": 40, "w": 0, "h": 0}]}
        for k, (number, rects) in enumerate(sorted(by_page.items())):
            page = writer.pages[number - 1]
            corners = [on_page(page, x, y) for r in rects for y in (r["y"], r["y"] + r["h"]) for x in (r["x"], r["x"] + r["w"])]
            quads = [v for corner in corners for v in corner]
            xs, ys = quads[::2], quads[1::2]
            bounds = (min(xs), min(ys), max(xs), max(ys))
            if gone or a.get("kind") == "pin":
                # a point: a sticky note whose icon stands just above and right of it
                x, y = corners[0]
                annot = Text(rect=(x, y, x + 18, y + 18), text="")
                annot[NameObject("/C")] = ArrayObject(FloatObject(v) for v in (0.94, 0.5, 0.0))
            elif a.get("kind") == "box":
                annot = Rectangle(rect=bounds)
                annot[NameObject("/C")] = ArrayObject(FloatObject(v) for v in (0.94, 0.5, 0.0))
            else:
                annot = Highlight(rect=bounds, quad_points=ArrayObject(FloatObject(round(v, 2)) for v in quads),
                                  highlight_color="ffb347" if a["comment"] else "ffe45c")
                if a.get("kind") == "strike":
                    annot[NameObject("/Subtype")] = NameObject("/StrikeOut")
                    annot[NameObject("/C")] = ArrayObject(FloatObject(v) for v in (0.82, 0.0, 0.0))
            annot[NameObject("/T")] = author
            said = [f"(on p. {a['rects'][0]['p']}, which the document does not have now)"] if gone else []
            said += [a["comment"]] + [f"{r.get('from') or author}: {r['text']}" for r in a.get("replies", [])]
            if any(said) and k == 0:
                annot[NameObject("/Contents")] = TextStringObject("\n\n".join(t for t in said if t))
            writer.add_annotation(page_number=number - 1, annotation=annot)
            count += 1
    out = export_path(doc)
    writer.write(str(out))
    return out, count


# what Tabs.wait returns when the author pressed Q: the --wait ends without a hand-over
STOPPED = "stopped"


def hc_session(terminal):
    """Say what runs in the hc terminal: "working" or "agent" (a coding assistant that does not work), "plain" (a shell),
    "gone" (no such terminal, or no hc) or "unknown" (hc did not answer in time or in a way we know)."""
    try:
        out = subprocess.run(["hc", "get", terminal], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=5)
    except OSError:
        return "gone"
    except subprocess.SubprocessError:
        return "unknown"
    if out.returncode:
        return "gone"
    try:
        status = json.loads(out.stdout).get("status")
    except (ValueError, AttributeError):
        return "unknown"
    # a plain shell has no status; an assistant has the app and its state
    if not isinstance(status, dict) or not status.get("app"):
        return "plain"
    return "working" if status.get("state") == "working" else "agent"


def hc_send(terminal, text):
    """Type ``text`` and Enter into the hc terminal; whether hc did it. Never with --force: a dialog is left alone."""
    try:
        return subprocess.run(["hc", "send", terminal, text], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=60).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def wake_message(doc, live):
    """The one line that tells an assistant of a hand-over, with the exact command (the path quoted for the shell)."""
    command = f"just-doc {shlex.quote(str(doc))}{' --live' if live else ''} --wait"
    return f"The author handed over comments on {doc.name} in just-doc. Run this, then answer them (just-doc --guide says how): {command}"


class Tabs:
    """The documents that are open in the window, one per tab.

    Every request runs in a thread of its own: what they share is read and changed with
    ``self.changed`` held, and nothing slow (git, a conversion, ssh) runs meanwhile.
    """
    GONE = 5   # seconds that a file must be missing to count as gone (an editor or git may write it anew)

    def __init__(self):
        self.docs = {}       # id -> path, in the order of the tabs
        self.focus = None    # id of the document that was opened last
        self.opened = 0      # counts the open requests, so the window shows each one once
        self.version = 0     # counts every change of the list
        self.connected = []  # for each window that listens for changes, a function that says whether it went away
        self.rev = {}        # id -> counts the changes of the comments that did not come from the window
        self.handed = {}     # id -> how often Ctrl+Enter was pressed in the document
        self.taken = {}      # id -> how many of those a --wait has seen
        self.waiting = {}    # id -> the --wait commands that are waiting now
        self.stops = {}      # id -> how often the author pressed Q while a --wait listened (see stop_wait)
        self.tokens = {}     # id -> one token for each --wait that waits now
        self.told = {}       # id -> the tokens of those that were told to stop and have not left yet
        self.wake = {}       # id -> how waking the assistant for the hand-over that is not taken went, see wake_session
        self.woken = {}      # id -> when the assistant was told of it last (time.monotonic)
        self.left = {}       # id -> when a --wait that asks again stopped waiting (time.monotonic)
        self.stamp = {}      # id -> the time of the last change of the file that the window knows of
        self.mtimes = {}     # id -> the time of the last change of the file, as seen last
        self.missing = {}    # id -> since when the file is not there (time.monotonic)
        self.logs = {}       # id -> the file of its repository that changes with every commit, and its time
        self.committing = set()  # ids whose PDF at the last commit is being kept, or is about to be
        self.commits = {}    # whether the document is converted -> its queue of those, see committed
        self.live = set()    # ids of the HTML pages that are shown live, not as a PDF
        self.terms = {}      # id -> the hc terminal (HC_TERMINAL_ID) the document was opened from
        self.opened_at = {}  # id -> when the document was opened last (time.time)
        self.roots = {}      # id -> the project folder of a local document, see project_root
        self.remote = {}     # id -> a document (live page or PDF) of a just-doc on another machine, see open_remote
        self.forwards = Forwards()
        self.spot = None     # the last forward search: its number, tab id and place (rect), and when it came
        self.quit = False    # set by the q key: the windows close and just-doc stops
        self.exit_reason = None  # why this just-doc stops, for its log (see serve)
        self.opening = 0     # until when (time.monotonic) a window that this just-doc opened is still starting
        self.changed = threading.Condition()  # with an RLock: its holder may take it again
        self.load = {}       # id -> (the error of the window with the document, or "" when it shows it; the file time then)
        self.stopping = False  # set when this just-doc stops: the windows are let go, to connect to the next one
        self.poke = threading.Event()  # set when a window connects: watch_remote looks at once
        self.labels = {}     # hc terminal -> the just-doc label it was given last ("live", "waiting")
        self.hc = queue.Queue()  # hc label commands, run in order by one thread, so that opening never waits

    def relabel(self, clear=False):
        """Label the hc terminals of the open documents with their state, for the hc sidebar.

        ``just-doc=waiting`` while a --wait waits for a document of the terminal, ``just-doc=live``
        while one is open, and no label once none is (or with ``clear``, when just-doc stops).
        Call with ``self.changed`` held. Without hc nothing happens.
        """
        want = {}
        if not clear and not self.quit:
            for key in self.docs:
                t = self.terms.get(key)
                if t:
                    state = "waiting" if self.listens(key) else "live"
                    want[t] = "waiting" if want.get(t) == "waiting" else state
        for t in set(self.labels) | set(want):
            if self.labels.get(t) != want.get(t):
                self.hc.put((t, want.get(t, "")))
        self.labels = want
        if not hasattr(self, "_hc_thread"):
            self._hc_thread = threading.Thread(target=self._run_hc, daemon=True)
            self._hc_thread.start()

    def _run_hc(self):
        while True:
            t, state = self.hc.get()
            try:
                subprocess.run(["hc", "label", t, f"just-doc={state}"], stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
            except (OSError, subprocess.SubprocessError):
                pass
            self.hc.task_done()

    def open(self, doc, live=False, terminal=None):
        # a page shown live is another tab than the same page as a PDF
        key = tab_key(doc, live)
        with self.changed:
            if key not in self.docs:
                self.load.pop(key, None)
            self.docs[key] = doc
            if live:
                self.live.add(key)
            if terminal:
                self.terms[key] = terminal
            self.opened_at[key] = time.time()
            self.focus = key
            self.opened += 1
            self.version += 1
            self.relabel()
            self.changed.notify_all()

    def close(self, key):
        with self.changed:
            if self.docs.pop(key, None) is not None:
                self.live.discard(key)
                self.remote.pop(key, None)
                self.wake.pop(key, None)
                if self.focus == key:
                    self.focus = next(reversed(self.docs), None)
                self.version += 1
                self.relabel()
                self.changed.notify_all()

    def open_remote(self, info):
        """Open a document of another machine as a tab and show it; return its id.

        ``info`` has the machine, its ssh target, the port of the just-doc there,
        and the id, name, path and file time of the document in that just-doc, and
        ``live`` (a live page, or a PDF; missing: a live page, as older versions
        showed only those).
        """
        key = hashlib.sha1(f"{info['machine']}\0{info['id']}".encode()).hexdigest()[:10]
        with self.changed:
            self.docs[key] = Path(info["path"])
            self.remote[key] = info
            self.focus = key
            self.opened += 1
            self.version += 1
            self.changed.notify_all()
        return key

    def remote_file(self, key, stamp, rev, wait=None):
        """Note the file time of a remote document and the count of changes of its comments there.

        A new file time makes the window load the document again, a new count its comments.
        ``wait`` is the (waiting, waits, pending, wake) of its tab there: the light of the tab here.
        """
        with self.changed:
            info = self.remote.get(key)
            if info is None:
                return
            if wait is not None:
                old = (info.get("waiting"), info.get("waits"), info.get("pending"), info.get("wake"))
                if old != wait:
                    info["waiting"], info["waits"], info["pending"], info["wake"] = wait
                    self.version += 1
                    self.changed.notify_all()
            if (info.get("file"), info.get("rev", 0)) != (stamp, rev):
                info["file"], info["rev"] = stamp, rev
                self.version += 1
                self.changed.notify_all()

    @property
    def windows(self):
        """The number of windows that listen for changes; one that was closed no longer counts."""
        with self.changed:
            return sum(not gone() for gone in self.connected)

    def file_time(self, key):
        """Return the time of the last change of the file of ``key``, or 0 when it is gone.

        A file that is missing for a moment (written anew by an editor, a git checkout)
        keeps its time; it is gone after GONE seconds.
        """
        with self.changed:
            try:
                self.mtimes[key] = self.docs[key].stat().st_mtime
            except (KeyError, OSError):
                since = self.missing.setdefault(key, time.monotonic())
                return self.mtimes.get(key, 0) if time.monotonic() - since < self.GONE else 0
            self.missing.pop(key, None)
            return self.mtimes[key]

    def comes_back(self, key, doc):
        """Wait while the file ``doc`` of the tab ``key`` is missing for a moment (see file_time)."""
        while not doc.is_file() and self.file_time(key):
            time.sleep(0.1)

    def set_load(self, key, error, keep=False):
        """Note how a window loaded the document ``key``: ``error``, or "" (None) when it shows it.

        ``keep``: an error noted already for the file as it is now stays (the server's own
        message, such as pandoc's, says more than the viewer's). Return the error noted, or None.
        """
        with self.changed:
            if key not in self.docs:
                return None
            old = self.load_error(key)
            if error and keep and old:
                return old
            if self.load.get(key) != (error or "", self.file_time(key)):
                self.load[key] = (error or "", self.file_time(key))
                self.version += 1
                self.changed.notify_all()
            return error or None

    def load_error(self, key):
        """Return the error of the window with the document ``key``, while its file is as it was then; else None."""
        got = self.load.get(key)
        if not got or not got[0] or self.file_time(key) != got[1]:
            return None
        return got[0]

    def shown(self):
        """The number of windows, counting one that is still starting, so that no command opens a second one."""
        return self.windows or (1 if time.monotonic() < self.opening else 0)

    def session(self):
        """Return what a new just-doc needs to show the same tabs: see restore."""
        with self.changed:
            out = []
            for key, doc in self.docs.items():
                remote = self.remote.get(key)
                if remote:
                    # a copy, as it is written to a file later; whether the machine answers is found out again
                    remote = {k: v for k, v in remote.items() if k != "offline"}
                out.append({"path": str(doc), "live": key in self.live, "terminal": self.terms.get(key),
                            "opened_at": self.opened_at.get(key), "remote": remote,
                            "pending": self.handed.get(key, 0) > self.taken.get(key, 0), "focus": key == self.focus,
                            # the same in every entry: an older just-doc takes only a list of tabs
                            "opened": self.opened})
            return out

    def restore(self, session):
        """Open the tabs of ``session`` (from session(), or from the listing of an older just-doc).

        A tab whose file is gone is left out. Return the list of those, as "path (why)".
        """
        focus, dropped = None, []
        for e in session:
            if not isinstance(e, dict) or not (e.get("remote") or e.get("path")):
                dropped.append(f"{e!r} (not a tab)")
                continue
            if e.get("remote"):
                # the just-doc of the other machine is asked only when the tab is shown
                try:
                    key = self.open_remote(e["remote"])
                except (KeyError, TypeError) as exc:
                    dropped.append(f"{e.get('path')} (a page of another machine without {exc})")
                    continue
            elif not Path(e["path"]).is_file():
                dropped.append(f"{e['path']} (file gone)")
                continue
            else:
                self.open(Path(e["path"]), bool(e.get("live")), e.get("terminal"))
                key = self.focus
            with self.changed:
                if e.get("opened_at"):
                    self.opened_at[key] = e["opened_at"]
                # a Ctrl+Enter that no --wait has taken yet stays for the next --wait
                if e.get("pending"):
                    self.handed[key], self.taken[key] = 1, 0
            if e.get("focus"):
                focus = key
        with self.changed:
            if focus:
                self.focus = focus
            # a window that connects again has shown these already: it stays on its tab
            self.opened = next((e["opened"] for e in session if isinstance(e, dict) and isinstance(e.get("opened"), int)),
                               self.opened)
            self.version += 1
            self.changed.notify_all()
        return dropped

    def keep_session(self, port):
        """Write the tabs to session_path(port) whenever they change, so that they outlast this just-doc."""
        last, seen = None, None
        while True:
            with self.changed:
                if seen == self.version:
                    self.changed.wait(5)
                seen = self.version
            now = self.session()
            if now != last:
                save_session(port, now)
                last = now

    def of_terminal(self, terminal):
        """Return ``[(id, time)]`` of the documents from ``terminal``, newest first.

        The time is when the document was opened or changed last (epoch seconds).
        """
        with self.changed:
            found = [(key, max(self.opened_at.get(key, 0), self.file_time(key)))
                     for key in self.docs if self.terms.get(key) == terminal]
        return sorted(found, key=lambda item: -item[1])

    def latest(self, terminal, key=None):
        """Return the id of the document from ``terminal`` that was opened or changed last, or None.

        With ``key``: that id, if the document is from ``terminal``, else None.
        """
        found = [k for k, _ in self.of_terminal(terminal)]
        if key is not None:
            return key if key in found else None
        return found[0] if found else None

    def select(self, key):
        """Show the tab ``key`` in the window."""
        with self.changed:
            self.focus = key
            self.opened += 1
            self.version += 1
            self.changed.notify_all()

    def jump(self, key, rect):
        """Tell the window to show a place of a document (a forward search)."""
        with self.changed:
            n = (self.spot["n"] if self.spot else 0) + 1
            self.spot = {"n": n, "id": key, "rect": rect, "at": time.monotonic()}
            self.version += 1
            self.changed.notify_all()

    def touch(self, key):
        """Tell the window that the comments of a document were changed from outside."""
        with self.changed:
            self.rev[key] = self.rev.get(key, 0) + 1
            self.version += 1
            self.changed.notify_all()

    AGAIN = 20   # seconds after which a new Ctrl+Enter tells an assistant again that did not come

    def hand(self, key):
        """Note a Ctrl+Enter; return ``(listening, wake)``.

        ``listening``: a --wait is there to get it. ``wake``: what is done for the assistant when none
        is (see ``wake_session``): "" when one listens, else "checking", "busy", "sent", "failed" or "none".
        """
        with self.changed:
            self.handed[key] = self.handed.get(key, 0) + 1
            listening = self.listens(key)
            if listening:
                self.wake.pop(key, None)
            # One message for a hand-over that is not taken. A new Ctrl+Enter tries again when nobody could be told,
            # or when the assistant was told a while ago and still has not come.
            elif (self.wake.get(key, "none") in ("none", "failed")
                  or self.wake[key] == "sent" and time.monotonic() - self.woken.get(key, 0) > self.AGAIN):
                term = self.terms.get(key)
                self.wake[key] = "checking" if term else "none"
                if term:
                    threading.Thread(target=self.wake_session, args=(key, term), daemon=True).start()
            self.version += 1
            self.changed.notify_all()
            return listening, "" if listening else self.wake.get(key, "")

    def _wake_wanted(self, key):
        """Whether the hand-over of ``key`` is still waiting for an assistant. Call with ``self.changed`` held."""
        return (key in self.docs and not self.quit and not self.stopping and self.handed.get(key, 0) > self.taken.get(key, 0)
                and not self.listens(key))

    def _wake_set(self, key, state):
        with self.changed:
            if self.handed.get(key, 0) <= self.taken.get(key, 0):
                # taken while hc was sending: the next hand-over starts anew
                self.wake.pop(key, None)
                return
            if state == "sent":
                self.woken[key] = time.monotonic()
            if self.wake.get(key) != state:
                self.wake[key] = state
                self.version += 1
                self.changed.notify_all()

    def wake_session(self, key, terminal):
        """Tell the coding assistant in the hc terminal of a document that the author handed comments over.

        Runs in a thread of its own, as hc takes its time. A plain shell is never written to. While the
        assistant works it may run --wait itself, so this looks again every few seconds and sends the
        message once it stops working, if the hand-over is still not taken. The result is in
        ``self.wake[key]`` for the window: "busy" (told when it is done), "sent", "failed" (hc did not
        send) or "none" (no terminal, or a shell in it).
        """
        while True:
            with self.changed:
                if not self._wake_wanted(key):
                    # taken, closed or stopped: nothing to say any more
                    if self.wake.get(key) in ("checking", "busy"):
                        self.wake.pop(key, None)
                    return
                doc, live = self.docs[key], key in self.live
            state = hc_session(terminal)
            if state == "working":
                self._wake_set(key, "busy")
                time.sleep(3)
                continue
            if state != "agent":
                self._wake_set(key, "failed" if state == "unknown" else "none")
                return
            with self.changed:
                if not self._wake_wanted(key):
                    continue
            ok = hc_send(terminal, wake_message(doc, live))
            self._wake_set(key, "sent" if ok else "failed")
            return

    def stop_wait(self, key):
        """The author pressed Q: end every --wait of the document without a hand-over.

        Return whether a --wait was there to stop. The one that is between two polls (see ``listens``)
        is stopped by its next poll, which carries the count of stops it knew (``since`` in ``wait``).
        """
        with self.changed:
            if key not in self.docs or not self.listens(key):
                return False
            self.stops[key] = self.stops.get(key, 0) + 1
            self.told[key] = set(self.tokens.get(key, ()))
            self.left.pop(key, None)
            self.version += 1
            self.relabel()
            self.changed.notify_all()
            return True

    def wait(self, key, seconds, gone=lambda: False, since=None):
        """Wait for a Ctrl+Enter that no --wait has seen yet; False when none came in time.

        ``gone`` tells whether the --wait went away (its command was stopped); it is
        asked every second, so the window stops showing it as waiting, and before a
        Ctrl+Enter is taken, which is then left for the next --wait.
        Returns STOPPED when the author pressed Q after ``since`` stops (the count the --wait last
        heard; without it, the count now, so a Q from before does not end a new --wait).
        """
        end, asks_again, token = time.monotonic() + seconds, False, object()
        with self.changed:
            if since is None:
                since = self.stops.get(key, 0)
            if self.handed.get(key, 0) <= self.taken.get(key, 0) and self.stops.get(key, 0) > since:
                return STOPPED
            if not self.listens(key):
                # the window shows that the assistant waits
                self.version += 1
                self.changed.notify_all()
            self.waiting[key] = self.waiting.get(key, 0) + 1
            self.tokens.setdefault(key, set()).add(token)
            self.relabel()
            try:
                while not gone():
                    if self.handed.get(key, 0) > self.taken.get(key, 0):
                        self.taken[key] = self.handed[key]
                        self.wake.pop(key, None)
                        return True
                    if token in self.told.get(key, ()):
                        return STOPPED
                    left = end - time.monotonic()
                    asks_again = left <= 0
                    if asks_again or key not in self.docs or self.quit or self.load_error(key):
                        return False
                    self.changed.wait(min(left, 1.0))
                return False
            finally:
                self.waiting[key] -= 1
                self.tokens[key].discard(token)
                self.told.get(key, set()).discard(token)
                if asks_again:
                    # it does so within 3 s (see listens); only after that is the terminal live again
                    self.left[key] = time.monotonic()
                    timer = threading.Timer(3.2, self._relabel_later)
                    timer.daemon = True
                    timer.start()
                else:
                    self.left.pop(key, None)
                    self._relabel_later()

    def give_back(self, key):
        """Leave the Ctrl+Enter that a --wait took to the next one: its answer did not arrive."""
        with self.changed:
            self.taken[key] = self.handed[key] - 1
            self.wake.pop(key, None)
            self.version += 1
            self.changed.notify_all()

    def _relabel_later(self):
        with self.changed:
            self.relabel()
            # the window takes the light of the tab off when no --wait came back
            self.version += 1
            self.changed.notify_all()

    def listens(self, key):
        """Whether a --wait waits for the document; it asks again every 25 s, so a short gap counts too."""
        return self.waits(key) > 0 or (key in self.left and time.monotonic() - self.left[key] < 3)

    def waits(self, key):
        """The number of --wait commands that wait for the document and were not told to stop."""
        return self.waiting.get(key, 0) - len(self.told.get(key, ()))

    def remote_tabs(self):
        """Return ``[(id, info)]`` of the documents of other machines (see open_remote)."""
        with self.changed:
            return list(self.remote.items())

    def reached(self, target, port, answers):
        """Note whether the just-doc on ``port`` of the ssh ``target`` answers, on its tabs here (``offline``)."""
        with self.changed:
            tabs = [info for info in self.remote.values()
                    if (info["target"], info["port"]) == (target, port) and bool(info.get("offline")) == answers]
            for info in tabs:
                info["offline"] = not answers
            if tabs:
                self.version += 1
                self.changed.notify_all()

    def listing(self):
        """Return the state of the window as /api/tabs and /api/events send it."""
        with self.changed:
            return self._listing()

    def _listing(self):
        tabs = []
        for key, doc in self.docs.items():
            info = self.remote.get(key)
            if info:
                # served by the just-doc of that machine, through an ssh forward
                live = info.get("live", True)
                tab = {"id": key, "name": f"{info['machine']}: {info['name']}", "path": f"{info['machine']}:{info['path']}",
                       "live": live, "remote": info["machine"], "rid": info["id"], "rev": info.get("rev", 0), "file": info.get("file"),
                       "waiting": False, "pending": False, "terminal": info.get("terminal"),
                       "root": info.get("root") or str(PurePosixPath(info["path"]).parent)}
                # whether a --wait there waits for it (the light of the tab)
                tab.update({"waiting": bool(info.get("waiting")), "waits": info.get("waits", 0),
                            "pending": bool(info.get("pending")), "wake": info.get("wake") or "",
                            # the machine did not answer the last time it was asked
                            "offline": bool(info.get("offline"))})
                if live:
                    tab["src"] = f"remote/{key}/live/{info['id']}/{urllib.parse.quote(info['name'])}"
                # a PDF: the viewer here; its requests for this id go on to the other machine
                tabs.append(tab)
                continue
            changed = self.file_time(key)
            # a file that is being written is left alone until it is a second old, or missing until it is gone
            if key not in self.stamp or not changed or (time.time() - changed > 1 and key not in self.missing):
                self.stamp[key] = changed
            live = key in self.live
            if not live:
                self.committed(key, doc)
            if key not in self.roots:
                self.roots[key] = str(project_root(doc))
            tabs.append({"id": key, "name": doc.name, "path": str(doc), "live": live, "rev": self.rev.get(key, 0),
                         "file": self.stamp[key], "waiting": self.listens(key), "waits": self.waits(key),
                         # a Ctrl+Enter that no --wait has taken yet
                         "pending": self.handed.get(key, 0) > self.taken.get(key, 0),
                         # what is done to tell the assistant of it: "checking", "busy", "sent", "failed", "none"
                         "wake": self.wake.get(key, "") if self.handed.get(key, 0) > self.taken.get(key, 0) else "",
                         "terminal": self.terms.get(key), "root": self.roots[key],
                         # how the window loaded it: null not yet, "" shown, else the error the author sees
                         "load": self.load_error(key) or ("" if key in self.load else None)})
        groups = group_tabs(tabs)
        # a jump is shown for half a minute, so a window that opens a moment later does it too
        spot = self.spot
        goto = {k: spot[k] for k in ("n", "id", "rect")} if spot and time.monotonic() - spot["at"] < 30 else None
        # build: the window loads itself again when just-doc was updated (restarted with another version)
        return {"tabs": tabs, "groups": groups, "focus": self.focus, "opened": self.opened, "goto": goto,
                "quit": self.quit, "build": VERSION}

    def committed(self, key, doc):
        """Have the PDF of a document kept as it is when a commit is made in its repository.

        git and a conversion take their time, so a thread does it, one document after the
        other. The documents that are converted have a thread of their own: a PDF that is
        not in git must be copied before it is built again, and does not wait for them.
        """
        if key in self.committing or (key in self.logs and self._log_time(key) == self.logs[key][1]):
            return
        slow = is_converted(doc)
        if slow not in self.commits:
            self.commits[slow] = queue.Queue()
            threading.Thread(target=self._keep_commits, args=(self.commits[slow],), daemon=True).start()
        self.committing.add(key)
        self.commits[slow].put((key, doc))

    def _log_time(self, key):
        try:
            return self.logs[key][0].stat().st_mtime
        except (AttributeError, OSError):
            return None

    def _keep_commits(self, jobs):
        """Do the jobs of committed, without holding ``self.changed``."""
        while True:
            key, doc = jobs.get()
            try:
                if key not in self.logs:
                    log = head_log(doc)
                    with self.changed:
                        self.logs[key] = [log, None]
                with self.changed:
                    log, seen = self.logs[key]
                    at = self.logs[key][1] = self._log_time(key)
                if at != seen:
                    commit_pdf(doc, log, now=seen is not None)
            except Exception:  # noqa: BLE001
                # noted in the log (see serve); the next job still runs
                threading.excepthook(threading.ExceptHookArgs((*sys.exc_info(), threading.current_thread())))
            finally:
                with self.changed:
                    self.committing.discard(key)


def project_root(path):
    """Return the project folder of a document: the nearest folder above it with a ``.git``, else its own folder."""
    path = Path(path)
    for folder in path.parents:
        if (folder / ".git").exists():
            return folder
    return path.parent


def group_tabs(tabs):
    """Group the tabs of the window by the session that opened them; set ``group`` on each tab.

    A group is the hc terminal that opened its documents, on its machine (``terminal``;
    ``remote`` is the machine name of a document of another machine). Documents without
    a terminal form the group "other" of their machine. Return the list of groups in the
    order of their first tab: ``id`` ("t1", "work2:t3", "other"), ``label``, ``machine``
    ("" here), ``terminal``, ``count``. The label is the last part of the common folder of
    the project folders of its documents (the repository folder where there is a ``.git``),
    with the machine in front for another machine; two equal labels get the terminal id.
    """
    groups = {}
    for tab in tabs:
        machine, terminal = tab.get("remote") or "", tab.get("terminal") or ""
        gid = (machine + ":" if machine else "") + (terminal or "other")
        tab["group"] = gid
        g = groups.setdefault(gid, {"id": gid, "machine": machine, "terminal": terminal, "count": 0, "roots": []})
        g["count"] += 1
        if terminal and tab.get("root"):
            g["roots"].append(tab["root"])
    for g in groups.values():
        name = "other"
        if g["roots"]:
            common = posixpath.commonpath(g["roots"]) if len({r.startswith("/") for r in g["roots"]}) == 1 else ""
            name = posixpath.basename(common.rstrip("/")) or common or "/"
        g["label"] = f"{g['machine']}: {name}" if g["machine"] else name
        del g["roots"]
    labels = [g["label"] for g in groups.values()]
    for g in groups.values():
        if labels.count(g["label"]) > 1 and g["terminal"]:
            g["label"] += f" {g['terminal']}"
    return list(groups.values())


def config():
    """Return the settings in ``~/.config/just-doc/config.json``, or none.

    ``{"ssh": "ssh", "machines": {"NAME": {"target": "user@host", "just-doc": "~/bin/just-doc"}}}``:
    the ssh command, and for a machine name the ssh target and the just-doc command there.
    """
    path = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "just-doc" / "config.json"
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as exc:
        print(f"just-doc: {path} is not read: {exc}", file=sys.stderr)
        return {}


def ssh_command():
    return shlex.split(config().get("ssh", "ssh"))


class Forwards:
    """Ports of this machine forwarded by ssh to the just-doc of another machine.

    A forward is made when it is first needed and closed after ten minutes in
    which nothing used it. When a shared connection to the host (ControlMaster)
    is open, the forward is added to it (``ssh -O forward``) and taken off again
    (``ssh -O cancel``); otherwise an own ``ssh -N -L`` keeps it.

    After a suspend or a change of the network a forward may still accept connections
    that nobody answers. One that gave no answer for TRUSTED seconds is therefore tried
    before it is used, and replaced when nothing comes back. Each just-doc has a lock of
    its own, so a machine that does not answer delays no other one.
    """
    IDLE = 600
    TRUSTED = 5    # seconds after an answer in which a forward is used without trying it
    LIMIT = 14     # seconds for reaching a machine, with a new connection
    SLOWEST = 150  # seconds for an answer of a just-doc that is reached (a conversion there)

    def __init__(self):
        self.lock = threading.Lock()   # held for a moment, for the dicts below
        self.open = {}    # (ssh target, port there) -> [ssh process or None (shared), port here, when last used]
        self.locks = {}   # (ssh target, port there) -> the lock of making, trying and closing its forward
        self.heard = {}   # port here -> when an answer came through it last; None: it is dead
        self.failed = {}  # (ssh target, port there) -> when it could not be reached last, and why
        self.procs = set()  # the own ssh processes, also one that is still connecting

    @staticmethod
    def _state(local, timeout=3):
        """Return what is behind the port ``local`` of this machine.

        "answers"; "closed": ssh forwards it, but nothing listens on the other machine;
        "silent": it accepts and nothing comes back; "refused": no forward.
        """
        conn = http.client.HTTPConnection("127.0.0.1", local, timeout=timeout)
        try:
            conn.connect()
        except OSError:
            return "refused"
        try:
            # any answer will do; this one takes a just-doc of any version no time
            conn.request("GET", "/favicon.ico")
            conn.getresponse().read()
            return "answers"
        except socket.timeout:
            return "silent"
        except (OSError, http.client.HTTPException):
            return "closed"
        finally:
            conn.close()

    @staticmethod
    def _control(target, what, *args):
        """Ask the shared connection to ``target`` to ``what`` (check, forward, cancel); return whether it did."""
        try:
            return subprocess.run(ssh_command() + ["-O", what, *args, "--", target], stdin=subprocess.DEVNULL,
                                  capture_output=True, timeout=3).returncode == 0
        except (OSError, subprocess.TimeoutExpired):
            return False

    @staticmethod
    def _spec(local, remote):
        return f"127.0.0.1:{local}:127.0.0.1:{remote}"

    def _lock_of(self, key):
        with self.lock:
            return self.locks.setdefault(key, threading.Lock())

    def port(self, target, remote, end=None):
        """Return the local port that leads to port ``remote`` on ``target``, where a just-doc answers.

        Raise RuntimeError when it is not reached until ``end`` (time.monotonic; default: in LIMIT seconds).
        """
        key, began = (target, remote), time.monotonic()
        with self._lock_of(key):
            at, why = self.failed.get(key, (0, ""))
            if at > began:
                # another request tried while this one waited for the lock: not once more for each
                raise RuntimeError(why)
            try:
                return self._port(key, end or began + self.LIMIT)
            except (OSError, RuntimeError) as exc:
                self.failed[key] = time.monotonic(), str(exc)
                raise RuntimeError(str(exc)) from exc

    def _port(self, key, end):
        fwd, shared = self.open.get(key), True
        if fwd:
            local, state = fwd[1], "refused"
            heard = self.heard.get(local, 0)
            if heard is None:
                state = "silent"
            elif not fwd[0] or fwd[0].poll() is None:
                if heard and time.monotonic() - heard < self.TRUSTED:
                    fwd[2] = time.monotonic()
                    return local
                state = self._state(local)
            if state in ("silent", "refused"):
                # a shared connection that answers nothing is dead, though ssh does not know it yet
                shared = bool(fwd[0]) or state == "refused"
                self._close(key, fwd)
                fwd = None
        if not fwd:
            fwd, state = self._make(key, end, shared)
            with self.lock:
                self.open[key] = fwd
        fwd[2] = time.monotonic()
        if state == "closed":
            raise RuntimeError(f"no just-doc answers on port {key[1]} there")
        self.heard[fwd[1]] = time.monotonic()
        return fwd[1]

    def _make(self, key, end, shared):
        """Make a forward until ``end``, with ``shared`` through the shared connection if it works.

        Return it as ``open`` keeps it and its _state: "answers" or "closed".
        """
        target, remote = key
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            local = sock.getsockname()[1]
        spec = self._spec(local, remote)
        if shared and self._control(target, "check"):
            self._control(target, "forward", "-L", spec)
            state = self._state(local)
            if state in ("answers", "closed"):
                return [None, local, 0], state
            # it is the user's connection, so it stays as it is; an own one is made instead
            self._control(target, "cancel", "-L", spec)
        cmd = ssh_command() + ["-N", "-o", "ExitOnForwardFailure=yes", "-o", "ControlMaster=no", "-o", "ControlPath=none",
                               "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=5",
                               "-o", "ServerAliveCountMax=2", "-L", spec, "--", target]
        with tempfile.TemporaryFile() as err:
            proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=err)
            with self.lock:
                self.procs.add(proc)
            while True:
                state = self._state(local, max(0.1, min(3, end - time.monotonic())))
                if state in ("answers", "closed"):
                    return [proc, local, 0], state
                if proc.poll() is not None:
                    err.seek(0)
                    why = err.read().decode("utf-8", "replace").strip()
                    self._end(proc)
                    raise RuntimeError(f"ssh {target} could not forward a port: {why}")
                if time.monotonic() > end:
                    self._end(proc)
                    raise RuntimeError(f"ssh {target} does not answer")
                time.sleep(0.1)

    def _end(self, proc):
        """Stop an own ssh process."""
        with self.lock:
            self.procs.discard(proc)
        if proc.poll() is None:
            proc.terminate()
            # collected later, so that it does not stay as a zombie
            threading.Thread(target=proc.wait, daemon=True).start()

    def _close(self, key, fwd):
        proc, local, _ = fwd
        with self.lock:
            self.open.pop(key, None)
            self.heard.pop(local, None)
        if proc:
            self._end(proc)
        else:
            self._control(key[0], "cancel", "-L", self._spec(local, key[1]))

    def _hear(self, local, at):
        """Set ``heard`` of the forward at the port ``local``, if it is still open."""
        with self.lock:
            if local in self.heard:
                self.heard[local] = at

    def request(self, target, remote, path, body=None, ctype="", repeat=False):
        """Ask the just-doc on port ``remote`` of ``target`` for ``path``; return the status, the type and the content.

        ``body`` is that of a POST request, None for GET. When the connection turns out to be
        dead, the request is sent once more through a new one, if the other machine cannot
        have it yet, for GET, or where ``repeat`` says that a second time does no harm.
        RuntimeError: no answer.
        """
        end, repeat = time.monotonic() + self.LIMIT, repeat or body is None
        for again in (True, False):
            local = self.port(target, remote, end)
            sent = False
            conn = http.client.HTTPConnection("127.0.0.1", local, timeout=3)
            try:
                conn.connect()
                conn.sock.settimeout(10)
                sent = True
                conn.request("GET" if body is None else "POST", path, body, {} if body is None else {"Content-Type": ctype})
                slowest = time.monotonic() + self.SLOWEST
                while not select.select([conn.sock], [], [], 3)[0]:
                    # a just-doc that is busy, or a dead connection?
                    if time.monotonic() > slowest or self._state(local) != "answers":
                        raise socket.timeout("it stopped answering")
                resp = conn.getresponse()
                got = resp.status, resp.headers.get("Content-Type"), resp.read()
                self._hear(local, time.monotonic())
                return got
            except (OSError, http.client.HTTPException) as exc:
                # dead, or to be tried before the next use
                self._hear(local, None if isinstance(exc, socket.timeout) else 0)
                if not again or (sent and not repeat):
                    raise RuntimeError(str(exc) or "it closed the connection") from exc
            finally:
                conn.close()

    def reap(self, everything=False):
        """Close the forwards that were not used for ten minutes, or all of them.

        One that is being made or tried is left for the next time. All of them is for a
        just-doc that stops: it waits at most 2 s for those, and ends every ssh of its own.
        """
        end = time.monotonic() + 2
        with self.lock:
            forwards = list(self.open.items())
        for key, fwd in forwards:
            if not everything and (not fwd[0] or fwd[0].poll() is None) and time.monotonic() - fwd[2] <= self.IDLE:
                continue
            lock = self._lock_of(key)
            if not lock.acquire(timeout=max(0, end - time.monotonic()) if everything else 0):
                continue
            try:
                if self.open.get(key) is fwd:
                    self._close(key, fwd)
            finally:
                lock.release()
        if everything:
            with self.lock:
                procs = list(self.procs)
            for proc in procs:
                self._end(proc)


def watch_remote(tabs):
    """Look whether a document of another machine changed, and whether a --wait there waits; close idle forwards.

    Every 2 s while a window is open, every 10 s without one (the light of the tab, the hc
    labels and the session stay right), and at once when a window connects. Each just-doc is
    asked in a thread of its own, so that one that does not answer delays no other one; it is
    asked again after 3 s, then 6 s, up to 30 s.
    """
    asking, pause, due = set(), {}, {}   # by (ssh target, port there); the last two in seconds and time.monotonic

    def look(where):
        try:
            status, _, body = tabs.forwards.request(*where, "/api/tabs")
            there = {t["id"]: t for t in json.loads(body)["tabs"]}
        except Exception:  # noqa: BLE001
            tabs.reached(*where, False)
            pause[where] = min(30, 2 * pause.get(where, 1.5))
            due[where] = time.monotonic() + pause[where]
        else:
            tabs.reached(*where, True)
            pause.pop(where, None)
            for key, info in tabs.remote_tabs():
                tab = there.get(info["id"])
                if tab and (info["target"], info["port"]) == where:
                    tabs.remote_file(key, tab["file"], tab.get("rev", 0),
                                     (bool(tab.get("waiting")), tab.get("waits", 0), bool(tab.get("pending")), tab.get("wake") or ""))
        finally:
            asking.discard(where)

    while True:
        if tabs.poke.wait(2 if tabs.windows else 10):
            due.clear()
        tabs.poke.clear()
        tabs.forwards.reap()
        for where in {(info["target"], info["port"]) for _, info in tabs.remote_tabs()}:
            if where not in asking and time.monotonic() >= due.get(where, 0):
                asking.add(where)
                threading.Thread(target=look, args=(where,), daemon=True).start()


@functools.lru_cache(maxsize=1)
def plotly_bundle():
    """Return Plotly followed by plotly-theme.js, as /_lib/plotly.min.js serves it; the files stay as they are."""
    lib = WEB / "_lib"
    return (lib / "plotly.min.js").read_bytes() + b"\n" + (lib / "plotly-theme.js").read_bytes()


# the requests of the viewer that a PDF of another machine answers there
REMOTE_ROUTES = ("/doc", "/api/info", "/api/annotations", "/api/done", "/api/rounds", "/api/before",
                 "/api/export", "/api/pdf", "/api/reply", "/api/load", "/api/stopwait")
# the requests that may be sent a second time when the first may have arrived (see Forwards.request)
REPEATABLE = ("/api/annotations", "/api/load", "/api/export", "/api/pdf")


def guarded(answer):
    """Make a method that answers a request send status 500 and the error when it fails, and log it."""
    @functools.wraps(answer)
    def guard(self):
        try:
            answer(self)
        except ConnectionError:
            # the window or the command went away
            self.close_connection = True
        except Exception as exc:  # noqa: BLE001
            self.server.handle_error(self.request, self.client_address)
            self.close_connection = True
            if not self.began:
                with contextlib.suppress(OSError):
                    self._json(500, {"error": f"{type(exc).__name__}: {exc}"})
    return guard


def make_handler(tabs):
    class Handler(SimpleHTTPRequestHandler):
        began = False   # whether the answer to the request is on its way

        extensions_map = {**SimpleHTTPRequestHandler.extensions_map, ".mjs": "text/javascript",
                          ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm"}

        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(WEB), **kwargs)

        def send_response(self, *args, **kwargs):
            self.began = True
            super().send_response(*args, **kwargs)

        def _send(self, code, body, ctype):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _json(self, code, obj):
            self._send(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

        def _route(self):
            """Return the route and the document that the request is about.

            The document is named by ``?d=<id>``; without it the first one is taken.
            """
            url = urllib.parse.urlsplit(self.path)
            key = urllib.parse.parse_qs(url.query).get("d", [None])[0]
            with tabs.changed:
                docs = dict(tabs.docs)
            return url.path, key, docs.get(key) if key else next(iter(docs.values()), None)

        def _events(self):
            """Send the list of tabs to a window, now and after every change.

            The list is looked at every two seconds too, to see a file that was changed.
            """
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            with tabs.changed:
                tabs.connected.append(self._gone)
                # it is no longer starting; a window of an older version loads itself again now
                tabs.opening = min(tabs.opening, time.monotonic() + 2)
            # the pages of other machines are looked at now, not in up to 10 s (see watch_remote)
            tabs.poke.set()
            sent = seen = None
            try:
                while True:
                    with tabs.changed:
                        if seen == tabs.version and not tabs.stopping:
                            tabs.changed.wait(2)
                        if tabs.stopping or self._gone():
                            # this just-doc stops: the window connects to the next one
                            break
                        seen, listing = tabs.version, tabs.listing()
                    if listing != sent:
                        self.wfile.write(f"data: {json.dumps(listing, ensure_ascii=False)}\n\n".encode("utf-8"))
                        sent = listing
                    else:
                        # a line that the window ignores; writing it fails once the window is closed
                        self.wfile.write(b": still here\n\n")
                    self.wfile.flush()
            except OSError:
                pass
            finally:
                with tabs.changed:
                    tabs.connected.remove(self._gone)

        def _live(self, route):
            """Send a file of the folder of a live page: ``/live/<id>/<path in the folder>``.

            Nothing outside that folder is sent, also not through a link.
            """
            _, _, key, rel = route.split("/", 3) if route.count("/") >= 3 else ("", "", "", "")
            doc = tabs.docs.get(key) if key in tabs.live else None
            rel = urllib.parse.unquote(rel)
            old = re.fullmatch(r"\.jd-(round\d+|commit)\.html", rel)
            if old and doc is not None:
                # an earlier version of the page, in the folder of the page so that its relative files work
                copy = kept_live(doc, old[1] + ".html")
                if old[1] == "commit":
                    body = git(doc, "show", "HEAD:./" + doc.name)
                else:
                    body = copy.read_bytes() if copy.exists() else None
                if body is not None and is_picture(doc):
                    # the picture as it was, inside its page
                    ctype = mimetypes.guess_type(doc.name)[0] or "application/octet-stream"
                    body = picture_page(doc.name, f"data:{ctype};base64," + base64.b64encode(body).decode())
                if body is None:
                    self._json(404, {"error": "the page is not in git, or not committed yet" if old[1] == "commit"
                                     else "the page of this round is not kept"})
                else:
                    self._send(200, body, "text/html; charset=utf-8")
                return
            main = doc is not None and rel == doc.name
            if main:
                tabs.comes_back(key, doc)
            try:
                base = doc.parent.resolve()
                file = (base / rel).resolve()
                if file == base or base not in file.parents or not file.is_file():
                    raise ValueError
                body = file.read_bytes()
            except (AttributeError, OSError, ValueError):
                if main:
                    # the page itself: the tab says so, and so do --wait and --read
                    error = f"the file is not there: {doc}"
                    tabs.set_load(key, error)
                    self._send(404, error_page(doc.name, error), "text/html; charset=utf-8")
                    return
                self._json(404, {"error": "not found"})
                return
            if main and not is_picture(doc):
                tabs.set_load(key, "")
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            if is_picture(doc) and file == doc.resolve() and "raw" not in query:
                # the page of a picture; the file time in the address of the picture makes a changed picture load anew
                src = urllib.parse.quote(file.name) + f"?raw={file.stat().st_mtime_ns}"
                self._send(200, picture_page(file.name, src), "text/html; charset=utf-8")
                return
            ctype = self.extensions_map.get(file.suffix.lower()) or mimetypes.guess_type(file.name)[0]
            self._send(200, body, ctype or "application/octet-stream")

        def _remote(self, body=None):
            """Pass ``/remote/<id>/<path>`` on to the just-doc of the other machine as ``/<path>``.

            ``body`` is the body of a POST request, None for GET.
            """
            url = urllib.parse.urlsplit(self.path)
            _, _, key, rest = (url.path.split("/", 3) + ["", "", "", ""])[:4]
            self._pass(tabs.remote.get(key), rest, url.query, body)

        def _pass(self, info, rest, query, body=None):
            """Ask the just-doc of the machine of ``info`` for ``/<rest>?<query>`` and send its answer on."""
            if info is None:
                self._json(404, {"error": "not found"})
                return
            try:
                code, ctype, body = tabs.forwards.request(
                    info["target"], info["port"], f"/{rest}" + (f"?{query}" if query else ""), body,
                    self.headers.get("Content-Type", ""), repeat=f"/{rest}" in REPEATABLE)
            except RuntimeError as exc:
                tabs.reached(info["target"], info["port"], False)
                self._json(502, {"error": f"{info['machine']}: {exc}"})
                return
            tabs.reached(info["target"], info["port"], True)
            self._send(code, body, ctype or "application/octet-stream")

        def _remote_pdf(self, route, key, body=None):
            """Pass a request for a PDF of another machine (``?d=`` is its tab here) on there; False if it is not one."""
            info = tabs.remote.get(key)
            if info is None or info.get("live", True) or route not in REMOTE_ROUTES:
                return False
            query = urllib.parse.urlsplit(self.path).query
            query = urllib.parse.urlencode([(k, info["id"] if k == "d" else v)
                                            for k, v in urllib.parse.parse_qsl(query, keep_blank_values=True)])
            self._pass(info, route.lstrip("/"), query, body)
            return True

        def _gone(self):
            """Whether the client closed its connection (a --wait whose command was stopped)."""
            try:
                if not select.select([self.connection], [], [], 0)[0]:
                    return False
                return self.connection.recv(1, socket.MSG_PEEK) == b""
            except (OSError, ValueError):
                # ValueError: closed here already
                return True

        @guarded
        def do_GET(self):
            route, key, doc = self._route()
            if self._remote_pdf(route, key):
                return
            if route.startswith("/live/"):
                self._live(route)
            elif route.startswith("/remote/"):
                self._remote()
            elif route == "/_lib/plotly.min.js":
                self._send(200, plotly_bundle(), "text/javascript")
            elif route == "/api/latest":
                # for --hc-terminal --print: the document of a terminal, without showing it
                query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
                terminal = query.get("t", [""])[0]
                if query.get("list"):
                    # every document of the terminal, newest first (for --list)
                    names = {t["id"]: t for t in tabs.listing()["tabs"]}
                    self._json(200, {"docs": [{**{k: names[key][k] for k in ("id", "name", "path", "live", "file")}, "time": stamp}
                                              for key, stamp in tabs.of_terminal(terminal) if key in names]})
                    return
                last = tabs.latest(terminal, query.get("id", [None])[0])
                tab = next((t for t in tabs.listing()["tabs"] if t["id"] == last), None)
                if tab is None:
                    self._json(404, {"error": "no document from this terminal"})
                else:
                    self._json(200, {k: tab[k] for k in ("id", "name", "path", "live", "file", "root")})
            elif route == "/api/events":
                self._events()
            elif route == "/api/tabs":
                self._json(200, {"app": "just-doc", "version": VERSION, "features": FEATURES, "windows": tabs.shown(),
                                 **tabs.listing()})
            elif route == "/api/session":
                self._json(200, {"version": VERSION, "tabs": tabs.session()})
            elif route in ("/", "/view"):
                self.path = "/tabs.html" if route == "/" else "/index.html"
                super().do_GET()
            elif route in ("/doc", "/api/info", "/api/annotations", "/api/wait", "/api/before", "/api/rounds") and doc is None:
                self._json(404, {"error": "this document is not open"})
            elif route == "/doc":
                tabs.comes_back(key, doc)
                try:
                    body = shown_pdf(doc).read_bytes()
                except (RuntimeError, OSError) as exc:
                    # the viewer shows it, and so do --wait and --read (see /api/load)
                    tabs.set_load(key, str(exc) if isinstance(exc, RuntimeError) else f"the file cannot be read: {exc}")
                    self._json(500, {"error": str(exc)})
                    return
                self._send(200, body, "application/pdf")
            elif route == "/api/before":
                # the document as it was at the last Ctrl+Enter or at the last commit
                query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
                commit = query.get("k") == ["commit"]
                old = (commit_pdf(doc, (tabs.logs.get(key) or [head_log(doc)])[0]) if commit
                       else kept(doc, f"round{int(query['n'][0])}") if query.get("k") == ["round"] else kept(doc, "handed"))
                if old is None or not old.exists():
                    self._json(404, {"error": "the version of the last commit is not known" if commit
                                     else "nothing was handed over yet (Ctrl+Enter)"})
                else:
                    self._send(200, old.read_bytes(), "application/pdf")
            elif route == "/api/was":
                # the words of a live page as they were at the Ctrl+Enter of round n
                query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
                try:
                    text = kept_live(doc, f"round{int(query['n'][0])}.txt").read_text(encoding="utf-8")
                except (OSError, KeyError, ValueError, TypeError, AttributeError):
                    self._json(404, {"error": "the text of this round is not kept"})
                else:
                    self._json(200, {"text": text})
            elif route == "/api/rounds":
                self._json(200, {"rounds": live_rounds(doc) if key in tabs.live else rounds(doc)})
            elif route == "/api/info":
                self._json(200, {"name": doc.name, "path": str(doc), "file": tabs.file_time(key or tab_key(doc))})
            elif route == "/api/annotations":
                try:
                    self._json(200, load_comments(doc, key in tabs.live))
                except UNREADABLE as exc:
                    self._json(500, {"error": f"{comments_path(doc, key in tabs.live).name} cannot be read: {exc}"})
            elif route == "/api/wait":
                # answers within half a minute, so the command notices when just-doc is gone
                query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
                seconds = query.get("s", ["25"])[0]
                # n: the stops (Q) that the command knew at its last poll; it comes back in "stops"
                since = int(query["n"][0]) if "n" in query else None
                if since is None:
                    with tabs.changed:
                        since = tabs.stops.get(key, 0)
                done = tabs.wait(key, min(25.0, float(seconds)), self._gone, since)
                stopped = done == STOPPED
                done = done is True
                if done:
                    # the comments that the --wait prints now: the window shows them as seen
                    mark_seen(doc, key in tabs.live)
                    tabs.touch(key)
                try:
                    # error: the window could not show the document, the author cannot comment on it
                    self._json(200, {"done": done, "error": None if done else tabs.load_error(key), "quit": tabs.quit,
                                     "stopped": stopped, "stops": since})
                except OSError:
                    if done:
                        tabs.give_back(key)
                    raise
            else:
                super().do_GET()

        def _body(self):
            size = int(self.headers.get("Content-Length", "0"))
            return json.loads(self.rfile.read(size).decode("utf-8"))

        @guarded
        def do_POST(self):
            route, key, doc = self._route()
            if route in REMOTE_ROUTES and key in tabs.remote and not tabs.remote[key].get("live", True):
                # comments, Ctrl+Enter and export of a PDF of another machine are kept there, where its agent runs
                self._remote_pdf(route, key, self.rfile.read(int(self.headers.get("Content-Length", "0"))))
                return
            if route.startswith("/remote/"):
                # the answers of a live page of another machine are kept there, where its agent runs
                self._remote(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
                return
            if route == "/api/answers":
                # Ctrl+Enter in a live page: its fields; JSON only, as /api/open
                try:
                    if self.headers.get("Content-Type") != "application/json":
                        raise ValueError("JSON expected")
                    if key not in tabs.live or doc is None:
                        raise ValueError("this is not a live page that is open")
                    obj = self._body()
                    answers = obj["answers"]
                    if not isinstance(answers, dict):
                        raise ValueError("answers must be an object")
                    text = obj.get("text")
                    number = save_answers(doc, answers)
                    keep_live_round(doc, number, text if isinstance(text, str) else "")
                except (OSError, KeyError, ValueError) as exc:
                    self._json(400, {"error": str(exc)})
                    return
                listening, wake = tabs.hand(key)
                self._json(200, {"ok": True, "round": number, "listening": listening, "wake": wake})
                return
            if route == "/api/open":
                # a web page cannot send JSON to another address, so this comes from the just-doc command
                if self.headers.get("Content-Type") != "application/json":
                    self._json(400, {"error": "JSON expected"})
                    return
                try:
                    obj = self._body()
                    new, live, terminal = Path(obj["path"]), bool(obj.get("live")), obj.get("terminal")
                    live = live or is_picture(new)
                    if not new.is_file():
                        raise ValueError(f"not found: {new}")
                    if cannot_show(new):
                        raise ValueError(cannot_show(new))
                    if live and new.suffix.lower() not in HTML + PICTURES:
                        raise ValueError("only an HTML file or a picture can be shown live")
                    if not live:
                        shown_pdf(new)
                except Exception as exc:  # noqa: BLE001
                    self._json(400, {"error": str(exc)})
                    return
                with tabs.changed:
                    windows = tabs.shown()
                    if obj.get("opens") and not windows:
                        # the command opens a window now: a command right after it counts it as open
                        tabs.opening = time.monotonic() + 20
                tabs.open(new, live, terminal)
                # connected: the windows that will load it now (the command waits briefly for the result)
                self._json(200, {"ok": True, "windows": windows, "connected": tabs.windows, "id": tab_key(new, live)})
                return
            if route == "/api/load":
                # the viewer of a document: it could not show it (error), or shows it (null); JSON only, as /api/open
                if self.headers.get("Content-Type") != "application/json" or key not in tabs.docs:
                    self._json(400, {"error": "JSON and an open document expected"})
                    return
                try:
                    error = self._body().get("error")
                except (ValueError, AttributeError) as exc:
                    self._json(400, {"error": str(exc)})
                    return
                self._json(200, {"error": tabs.set_load(key, str(error)[:2000] if error else None, keep=True)})
                return
            if route == "/api/focus":
                # the tab of the document that a terminal opened or changed last; JSON only, as above
                if self.headers.get("Content-Type") != "application/json":
                    self._json(400, {"error": "JSON expected"})
                    return
                body = self._body()
                key = tabs.latest(str(body.get("terminal")), body.get("id"))
                if key is None:
                    self._json(404, {"error": "no document from this terminal"})
                    return
                tabs.select(key)
                self._json(200, {"ok": True, "name": tabs.docs[key].name, "windows": tabs.shown()})
                return
            if route == "/api/remote":
                # a document of another machine, from --hc-machine; JSON only, as above
                if self.headers.get("Content-Type") != "application/json":
                    self._json(400, {"error": "JSON expected"})
                    return
                try:
                    obj = self._body()
                    info = {k: obj[k] for k in ("machine", "port", "id", "name", "path", "file")}
                    info["live"] = bool(obj.get("live", True))
                    # the hc terminal there and the project folder there, for the group of the tab
                    info["terminal"] = str(obj["terminal"]) if obj.get("terminal") else None
                    info["root"] = str(obj["root"]) if obj.get("root") else None
                    # the ssh target comes from the machine name here, never from the request
                    info["target"], info["port"] = machine_target(str(info["machine"]))[0], int(info["port"])
                    tabs.forwards.port(info["target"], info["port"])
                except (KeyError, TypeError, ValueError, OSError, RuntimeError) as exc:
                    self._json(502, {"error": str(exc)})
                    return
                windows = tabs.shown()
                tabs.open_remote(info)
                self._json(200, {"ok": True, "windows": windows})
                return
            if route == "/api/goto":
                # JSON only, as for /api/open: another web page cannot make the window jump
                if self.headers.get("Content-Type") != "application/json":
                    self._json(400, {"error": "JSON expected"})
                    return
                try:
                    obj = self._body()
                    path = str(obj["path"])
                    rect = {k: float(obj[k]) for k in ("p", "x", "y", "w", "h")}
                    if not all(math.isfinite(v) for v in rect.values()):
                        raise ValueError("numbers expected")
                except Exception as exc:  # noqa: BLE001
                    self._json(400, {"error": str(exc)})
                    return
                found = next((k for k, d in dict(tabs.docs).items() if str(d) == path), None)
                if found is None:
                    self._json(404, {"error": "this document is not open"})
                    return
                windows = tabs.windows
                tabs.jump(found, {**rect, "p": int(rect["p"])})
                self._json(200, {"ok": True, "windows": windows})
                return
            if route == "/api/quit":
                # as for /api/open: JSON only, so that another web page cannot stop just-doc
                if self.headers.get("Content-Type") != "application/json":
                    self._json(400, {"error": "JSON expected"})
                    return
                with tabs.changed:
                    tabs.quit = True
                    tabs.exit_reason = "quit from the window (q y)"
                    tabs.version += 1
                    tabs.relabel(clear=True)
                    tabs.changed.notify_all()
                self._json(200, {"ok": True})
                # a moment later, so that every window still hears of it and closes
                # (and once the hc labels are cleared, for at most 3 s more)
                def stop(server=self.server):
                    end = time.monotonic() + 3
                    while tabs.hc.unfinished_tasks and time.monotonic() < end:
                        time.sleep(0.05)
                    server.shutdown()
                timer = threading.Timer(0.7, stop)
                timer.daemon = True
                timer.start()
                return
            if route == "/api/stop":
                # a newer just-doc takes over (see restart): stop without closing the windows, which
                # connect again to the new one and load themselves again; JSON only, as /api/quit
                if self.headers.get("Content-Type") != "application/json":
                    self._json(400, {"error": "JSON expected"})
                    return
                tabs.exit_reason = "stopped by a just-doc of another version, which takes over"
                self._json(200, {"ok": True})
                # at once: serve() then closes the port, so the new one can start (see restart)
                threading.Thread(target=self.server.shutdown, daemon=True).start()
                return
            if route == "/api/stopwait":
                # Q in the window; JSON only, as /api/quit, so that another web page cannot end a --wait
                if self.headers.get("Content-Type") != "application/json":
                    self._json(400, {"error": "JSON expected"})
                    return
                self._json(200, {"ok": True, "stopped": bool(key and tabs.stop_wait(key))})
                return
            if route == "/api/close":
                tabs.close(key)
                self._json(200, {"ok": True})
                return
            if route == "/api/source" and key in tabs.remote:
                self._json(400, {"error": "this PDF is on another machine, and so is its source"})
                return
            if route not in ("/api/export", "/api/pdf", "/api/annotations", "/api/reply", "/api/done", "/api/source") or doc is None:
                self._json(404, {"error": "not found"})
                return
            if route == "/api/source":
                # starts a program, so JSON only: another web page cannot send it
                try:
                    if self.headers.get("Content-Type") != "application/json":
                        raise ValueError("JSON expected")
                    obj = self._body()
                    where = open_source(doc, int(obj["p"]), float(obj["x"]), float(obj["y"]))
                except Exception as exc:  # noqa: BLE001
                    self._json(400, {"error": str(exc)})
                    return
                self._json(200, {"ok": True, "file": where[0], "line": where[1]})
                return
            if route == "/api/done":
                try:
                    new_round(doc)
                except (OSError, RuntimeError):
                    pass
                listening, wake = tabs.hand(key)
                self._json(200, {"ok": True, "listening": listening, "wake": wake})
                return
            if route == "/api/reply":
                try:
                    if self.headers.get("Content-Type") != "application/json":
                        raise ValueError("JSON expected")
                    obj = self._body()
                    text = obj.get("text")
                    answer(doc, str(obj["ref"]), None if text is None else str(text), str(obj.get("from", "")),
                           key in tabs.live)
                except Exception as exc:  # noqa: BLE001
                    self._json(400, {"error": str(exc)})
                    return
                tabs.touch(key)
                self._json(200, {"ok": True})
                return
            if route == "/api/pdf":
                # the PDF made from a markdown or an HTML file, saved next to it without comments
                if not is_converted(doc):
                    self._json(400, {"error": "this document is a PDF already"})
                    return
                try:
                    out = doc.with_suffix(".pdf")
                    shutil.copyfile(shown_pdf(doc), out)
                except (OSError, RuntimeError) as exc:
                    self._json(500, {"error": str(exc)})
                    return
                self._json(200, {"ok": True, "file": out.name})
                return
            if route == "/api/export":
                try:
                    out, count = export(doc)
                except Exception as exc:  # noqa: BLE001
                    self._json(500, {"error": str(exc)})
                    return
                self._json(200, {"ok": True, "file": out.name, "n": count})
                return
            try:
                obj = self._body()
                if not isinstance(obj.get("annots"), list):
                    raise ValueError("annots must be a list")
            except Exception as exc:  # noqa: BLE001
                self._json(400, {"error": str(exc)})
                return
            try:
                with WRITING:
                    if isinstance(obj.get("changed"), list):
                        annots = merge_comments(doc, obj, key in tabs.live)
                    else:   # a window of an older just-doc: the whole list
                        annots = obj["annots"]
                        keep_replies(doc, annots, key in tabs.live)
                        numbered(annots)
                        save_comments(doc, annots, key in tabs.live)
            except UNREADABLE as exc:
                self._json(500, {"error": f"{comments_path(doc, key in tabs.live).name} cannot be read or written: {exc}"})
                return
            if "changed" in obj:
                tabs.touch(key)   # the other windows
            self._json(200, {"ok": True, "n": len(annots), "annots": annots})

        def end_headers(self):
            self.send_header("Cache-Control", "no-store")
            super().end_headers()

        def log_message(self, *args):
            pass

    return Handler


def has_display():
    """Whether a window can be opened: on Linux, not over ssh without a display."""
    return not sys.platform.startswith("linux") or bool(os.environ.get("WAYLAND_DISPLAY") or os.environ.get("DISPLAY"))


def open_window(url):
    """Open ``url`` in a chromeless app window, or in the default browser; nothing on a machine without a display."""
    if not has_display():
        return
    for name in BROWSERS:
        exe = shutil.which(name)
        if exe:
            # a service of its own (see detach): the window outlives the just-doc that opened it,
            # which a newer version replaces, and the command or popup that started either
            if not systemd_service([exe, f"--app={url}"], "just-doc window"):
                subprocess.Popen([exe, f"--app={url}"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                 start_new_session=True, env=detached_env())
            return
    webbrowser.open(url)


_held = threading.local()


@contextlib.contextmanager
def server_lock(port):
    """Hold the lock of starting, finding and updating the just-doc of ``port`` (Linux, macOS).

    Two commands at the same moment would otherwise both start a just-doc, or
    both restart one; the second waits here and then finds the first one's.
    The same process may take it again (a restart inside a hand-over).
    """
    depth = getattr(_held, "depth", 0)
    if depth:
        _held.depth = depth + 1
        try:
            yield
        finally:
            _held.depth -= 1
        return
    with open(cache_dir() / f"server-{port or PORT}.lock", "w") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        _held.depth = 1
        try:
            yield
        finally:
            _held.depth = 0
            fcntl.flock(f, fcntl.LOCK_UN)


def port_free(port):
    """Whether a just-doc could listen on ``port`` now."""
    with socket.socket() as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False


def port_owner(port):
    """Return the process id that listens on the local TCP ``port``, or None (Linux only)."""
    inodes = set()
    for table in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            lines = Path(table).read_text().splitlines()[1:]
        except OSError:
            continue
        for line in lines:
            f = line.split()
            # state 0A: listening
            if int(f[1].rsplit(":", 1)[1], 16) == port and f[3] == "0A":
                inodes.add(f[9])
    for proc in Path("/proc").glob("[0-9]*"):
        try:
            for fd in (proc / "fd").iterdir():
                if os.readlink(fd) in {f"socket:[{i}]" for i in inodes}:
                    return int(proc.name)
        except OSError:
            continue
    return None


def busy(state):
    """Whether a --wait waits on the just-doc whose /api/tabs answer is ``state``."""
    # an older just-doc has only "waiting", which stays true for 3 s after a --wait ended; the
    # --wait of a document of another machine waits on the just-doc there, not on this one
    return any(t.get("waits", t.get("waiting")) for t in state.get("tabs", []) if not t.get("remote"))


# the marks of the hc terminal a command runs in, which a process of its own must not carry: hc
# ends every process with its HC_SCOPE (hangup, then terminate) when that terminal's holder goes,
# as an hc popup's does when it closes, also one in a systemd service of its own
TERMINAL_MARKS = ("HC_SCOPE", "OSC7577_TOKEN", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET")


def detached_env():
    """The environment of a process of its own (see detach): this one without TERMINAL_MARKS."""
    return {k: v for k, v in os.environ.items() if k not in TERMINAL_MARKS}


def detach(code):
    """Run ``python -c code`` of this just-doc as a process of its own, which outlives the command.

    On Linux with a user systemd it is a service of its own (``systemd-run --user``),
    started by systemd and not by the command: closing what ran the command (a terminal,
    an hc popup, an agent's shell, each of which may stop everything started under it)
    does not take it along. Otherwise it gets a session of its own (no terminal, so no
    SIGHUP, and out of the process group of the caller). No stdin, stdout or stderr.
    """
    py = [sys.executable, "-c", code]
    if systemd_service(py, "just-doc"):
        return None
    return subprocess.Popen(py, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            start_new_session=True, env=detached_env())


def systemd_service(argv, description):
    """Start ``argv`` as a user systemd service of its own; False without a user systemd.

    The service starts with an empty environment: it gets this one (names only, so the
    values are not on the command line) and this directory, without the marks of the
    hc terminal (TERMINAL_MARKS) and without values systemd refuses (not UTF-8), which
    would make it fail and the process start under the command after all.
    """
    if not (sys.platform.startswith("linux") and shutil.which("systemd-run") and os.environ.get("XDG_RUNTIME_DIR")):
        return False

    def usable(value):
        try:
            value.encode("utf-8")
            return True
        except UnicodeEncodeError:
            return False
    names = [k for k, v in detached_env().items() if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", k) and usable(v)]
    try:
        res = subprocess.run(["systemd-run", "--user", "--quiet", "--collect", "--same-dir",
                              f"--description={description}", "-p", "StandardOutput=null", "-p", "StandardError=null"]
                             + [f"--setenv={k}" for k in names] + ["--"] + argv,
                             timeout=10, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired):
        return False
    # without a user systemd (a container, ssh without a session) it fails at once
    return res.returncode == 0


def answers(url, timeout=10):
    """Return the /api/tabs answer of the just-doc at ``url``, or None when no just-doc answers there.

    A port on which nothing listens says so at once; the time is for a just-doc that is busy.
    """
    try:
        state = ask(url + "api/tabs", timeout=timeout)
    except Exception:  # noqa: BLE001
        return None
    return state if state.get("app") == "just-doc" else None


def server_url(port, start=False, window=False, needs=()):
    """Return ``(url, state, started)`` of the just-doc of ``port`` (default PORT), updated to this version.

    With ``start``, a just-doc is started in the background when none runs (see detach),
    with the tabs it had when it stopped (see run_server); ``window``: it opens its window.
    Without ``start`` and none running: (None, None, False). A port that another program
    holds is skipped for the next one. Commands at the same moment take turns (server_lock).
    """
    first = port or PORT
    with server_lock(first):
        for candidate in range(first, first + 20):
            url = f"http://127.0.0.1:{candidate}/"
            if not port_free(candidate):
                # a just-doc that is busy may take a few seconds to answer
                state = answers(url)
                if state is None:
                    continue
                return url, current(url, state, needs), False
            if not start:
                return None, None, False
            detach(f"import just_doc; just_doc.run_server({candidate}, {bool(window)})")
            for _ in range(150):
                time.sleep(0.1)
                state = answers(url, timeout=1)
                if state:
                    return url, state, True
            raise RuntimeError(f"just-doc did not start on port {candidate}; see {cache_dir() / f'server-{candidate}.log'}")
    raise RuntimeError("no free port found")


def run_server(port, window, expect=False):
    """Serve on ``port`` the tabs saved in session_path(port): the ones of the last just-doc there.

    Started by server_url and restart, which hold the lock of the port while it starts.
    """
    serve(None, port, window, session=load_session(port), exact=True, locked=True, expect=expect, saved=True)


def restart(url, state):
    """Stop the just-doc at ``url`` and start this version in its place, with the same tabs.

    Comments and answers are on disk already; the tabs, the hc terminals they came
    from and a Ctrl+Enter that no --wait has taken yet are carried over, through
    session_path, which stays: when the new one does not start, ``just-doc`` without
    a file brings them back. A window of a just-doc that can be updated this way stays
    and loads itself again; the window of an older one closes, and a new one opens
    when there is a display.
    """
    port = urllib.parse.urlsplit(url).port
    newer = "session" in state.get("features", [])
    if newer:
        session = ask(url + "api/session", timeout=5)["tabs"]
    else:
        # an older just-doc: its listing has the documents, without terminals; its pages of
        # other machines cannot be opened again from it
        session = [{"path": t["path"], "live": bool(t.get("live")), "pending": bool(t.get("pending")),
                    "focus": t["id"] == state.get("focus")} for t in state.get("tabs", []) if not t.get("remote")]
        gone = [t["path"] for t in state.get("tabs", []) if t.get("remote")]
        if gone:
            log(port, f"restart: dropped {', '.join(gone)} (a page of another machine in a just-doc too old to say how to reach it)")
    save_session(port, session)
    log(port, f"restart: {state.get('version')} -> {VERSION}, {len(session)} tab(s), by pid {os.getpid()}")
    began = time.monotonic()
    try:
        ask(url + ("api/stop" if newer else "api/quit"), {}, timeout=5)
    except Exception:  # noqa: BLE001
        pass
    for attempt in range(100):
        if port_free(port):
            break
        if attempt == 50:
            # it did not stop by itself
            pid = port_owner(port)
            if pid:
                log(port, f"restart: the old just-doc (pid {pid}) did not stop; SIGTERM")
                os.kill(pid, signal.SIGTERM)
        time.sleep(0.1)
    else:
        log(port, "restart failed: the old just-doc could not be stopped")
        raise RuntimeError(f"the just-doc at {url} runs another version and could not be stopped; stop it and run this again")
    window = not newer and state.get("windows", 0) > 0
    # the windows of a newer one connect again by themselves, in a few seconds
    expect = newer and state.get("windows", 0) > 0
    detach(f"import just_doc; just_doc.run_server({port}, {window}, {expect})")
    for _ in range(150):
        time.sleep(0.1)
        try:
            got = ask(url + "api/tabs", timeout=1)
        except Exception:  # noqa: BLE001
            continue
        if got.get("version") == VERSION:
            log(port, f"restart: the new just-doc answers after {time.monotonic() - began:.1f} s")
            kept = len(got.get("tabs", []))
            print(f"just-doc: updated the running just-doc at {url} to this version ({kept} tab(s) kept"
                  + (f", {len(session) - kept} dropped, see {cache_dir() / f'server-{port}.log'}" if kept < len(session) else "")
                  + ")", file=sys.stderr)
            return
    log(port, "restart failed: the new just-doc did not answer in 15 s")
    raise RuntimeError(f"the new just-doc at {url} did not start; its tabs are kept: `just-doc` without a file "
                       f"starts it with them (log: {cache_dir() / f'server-{port}.log'})")


def resume(port, window, saved=None, expect=False):
    """Serve on ``port`` the tabs saved by restart: in the file ``saved``, else in session_path(port)."""
    if saved and Path(saved).exists():
        save_session(port, json.loads(Path(saved).read_text(encoding="utf-8")))
        Path(saved).unlink(missing_ok=True)
    run_server(port, window, expect)


def current(url, state, needs=()):
    """Return the /api/tabs answer ``state`` of the just-doc at ``url``, after updating it to this version.

    A just-doc of another version is restarted as this one (see restart) unless a
    --wait waits on it; then it stays as it is, with a note, and a request that it
    cannot do (``needs``, names from FEATURES) ends this command.
    """
    if state.get("version") == VERSION:
        return state
    with server_lock(urllib.parse.urlsplit(url).port):
        # another command may have updated it while this one waited for the lock
        state = ask(url + "api/tabs", timeout=5)
        if state.get("version") == VERSION:
            return state
        if not busy(state):
            restart(url, state)
            return ask(url + "api/tabs", timeout=5)
    message = (f"the just-doc at {url} runs another version; it is updated when the just-doc --wait "
               "that waits on it ends")
    missing = [n for n in needs if n not in state.get("features", [])]
    if missing:
        fail(f"{message}; until then it cannot do this ({', '.join(missing)})")
    print(f"just-doc: note: {message}", file=sys.stderr)
    return state


def update_later(url):
    """After a --wait: update the just-doc at ``url`` in the background once no --wait waits on it."""
    try:
        if ask(url + "api/tabs", timeout=2).get("version") == VERSION:
            return
    except Exception:  # noqa: BLE001
        return
    detach(f"import just_doc; just_doc.update_when_idle({url!r})")


def update_when_idle(url):
    # an older just-doc counts a --wait as waiting for 3 s after it ended
    time.sleep(4)
    try:
        state = ask(url + "api/tabs", timeout=2)
        if state.get("version") != VERSION and not busy(state):
            current(url, state)
    except Exception:  # noqa: BLE001
        pass


def hand_over(url, doc, live=False, terminal=None, opens=False, checked=False):
    """Open ``doc`` as a tab of the just-doc that runs at ``url``.

    Returns the answer of the just-doc (``windows``: the number of its windows, ``id``: the
    tab), or None when no just-doc answers there. ``opens``: the command opens a window when there is none; ``checked``: the just-doc
    there was found and updated already (see server_url).
    """
    if not checked:
        state = answers(url)
        if state is None:
            return None
        current(url, state, ["live"] if live else [])
    body = {"path": str(doc), "live": live, "terminal": terminal, "opens": opens}
    req = urllib.request.Request(url + "api/open", data=json.dumps(body).encode("utf-8"),
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as exc:
        raise RuntimeError(json.loads(exc.read()).get("error", str(exc))) from exc


def load_result(url, key, seconds=3):
    """Wait up to ``seconds`` for the window of the just-doc at ``url`` to load the tab ``key``.

    Return the error it had, or None: shown, or no result in time.
    """
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        try:
            tab = next((t for t in ask(url + "api/tabs", timeout=2).get("tabs", []) if t["id"] == key), None)
        except Exception:  # noqa: BLE001
            return None
        if tab is None or tab.get("load") is not None:
            return tab and tab.get("load") or None
        time.sleep(0.1)
    return None


def window_error(doc, port, live=False):
    """Return the error the window of a running just-doc has with ``doc`` (not shown to the author), or None."""
    first = port or PORT
    for candidate in range(first, first + 20):
        state = answers(f"http://127.0.0.1:{candidate}/")
        for tab in state.get("tabs", []) if state else []:
            if tab["path"] == str(doc) and bool(tab.get("live")) == live and not tab.get("remote") and tab.get("load"):
                return tab["load"]
    return None


def not_shown(doc, error):
    """The message for a document that the window cannot show: the author does not see it."""
    return (f"just-doc: the window cannot show {doc.name}: {error}\n"
            "The author sees this error instead of the document and cannot comment on it. "
            "Fix the file (the window loads it again by itself) and run the command again.")


GUIDE_HASH = hashlib.sha1(GUIDE.encode()).hexdigest()[:10]


def guide_reader():
    """Who reads the guide: the hc terminal of the assistant (each assistant runs in one), else this machine."""
    return os.environ.get("HC_TERMINAL_ID") or "machine"


def guide_read(mark=False):
    """Note that the assistant read this GUIDE (``mark``), or return a line once when it read an older one.

    The hashes are kept per reader (guide_reader) in ``cache_dir()/guide-read.json``.
    """
    path, reader = cache_dir() / "guide-read.json", guide_reader()
    try:
        seen = json.loads(path.read_text(encoding="utf-8"))
        seen = seen if isinstance(seen, dict) else {}
    except (OSError, ValueError):
        seen = {}
    if seen.get(reader) == GUIDE_HASH:
        return ""
    seen.pop(reader, None)
    seen[reader] = GUIDE_HASH
    # the last 200 readers
    seen = dict(list(seen.items())[-200:])
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(seen, f)
        os.replace(tmp, path)
    except OSError:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
    return "" if mark else "just-doc: the guide changed since you read it; run just-doc --guide"


def ask(url, body=None, timeout=5):
    """Send a request to a running just-doc and return its JSON answer."""
    data = None if body is None else json.dumps(body).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as exc:
        raise RuntimeError(json.loads(exc.read()).get("error", str(exc))) from exc


def running(doc, port, live=False):
    """Find the just-doc that has ``doc`` open (``live``: as a live page).

    Returns its address, the id of the tab and the number of its windows, or None.
    Says so when that just-doc runs another version of the code than this command.
    """
    first = port or PORT
    for candidate in range(first, first + 20):
        url = f"http://127.0.0.1:{candidate}/"
        state = answers(url)
        for tab in state.get("tabs", []) if state else []:
            if tab["path"] == str(doc) and bool(tab.get("live")) == live:
                state = current(url, state, ["live-comments"] if live else [])
                # the tab id stays the same in a just-doc that was updated
                return url, tab["id"], state["windows"]
    return None


def reply(doc, replies, done, name, port, live=False):
    """Add replies to comments and mark comments as done (``live``: of the live page).

    This goes through the running just-doc, so that its window shows them.
    """
    found = running(doc, port, live)
    annots = load_comments(doc, live)["annots"]
    # a number stays with its comment, so it means the one --wait printed
    changes = [(find_comment(doc, annots, ref, live).get("id", ref), text) for ref, text in replies]
    changes += [(find_comment(doc, annots, ref, live).get("id", ref), None) for ref in done]
    for ref, text in changes:
        if found:
            ask(f"{found[0]}api/reply?d={found[1]}", {"ref": ref, "text": text, "from": name}, timeout=30)
        else:
            answer(doc, ref, text, name, live)
    print(f"{len(replies)} reply(ies), {len(done)} done -> {comments_path(doc, live).name}"
          + ("" if found else " (not open in a window)"))


def comes_again(url, key, seconds=15):
    """Wait up to ``seconds`` for the just-doc at ``url`` to answer with the tab ``key`` (it was started again)."""
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        state = answers(url, timeout=5)
        if state and any(tab["id"] == key for tab in state["tabs"]):
            return True
        time.sleep(0.2)
    return False


def wait(doc, port, window, as_json, limit, live=False):
    """Open ``doc`` if it is not open, wait for Ctrl+Enter in its window, then print the comments.

    For a ``live`` page print its open comments and the answers: its fields at the Ctrl+Enter.
    Exit status 2: ``limit`` seconds passed; 3: the author pressed Q, nothing was handed over.
    """
    found = running(doc, port, live)
    if found and window and not found[2]:
        open_window(found[0])
    if not found:
        # into the running just-doc, or one started in the background, which stays when this command ends
        open_doc(doc, port, window, live, quiet=True)
        for _ in range(100):
            time.sleep(0.1)
            found = running(doc, port, live)
            if found:
                break
        else:
            raise RuntimeError("could not open the document")
    url, key, _ = found
    print(f"{doc.name}: waiting for Ctrl+Enter in the window, {url}", flush=True)
    end = time.monotonic() + limit if limit else None
    stops = ""   # the stops (Q) heard so far; sent with each poll, so a Q between two polls is not lost
    while True:
        left = min(25, end - time.monotonic()) if end else 25
        if left <= 0:
            print("no Ctrl+Enter yet; run the same command again to keep waiting")
            sys.exit(2)
        try:
            got = ask(f"{url}api/wait?d={key}&s={left:.0f}{stops}", timeout=60)
        except RuntimeError as exc:
            if getattr(exc.__cause__, "code", 404) != 404:
                raise
            raise RuntimeError("the tab was closed") from exc
        except (OSError, http.client.HTTPException, ValueError) as exc:
            if not comes_again(url, key):
                raise RuntimeError("just-doc was stopped") from exc
            continue
        if got["done"]:
            break
        if got.get("stopped"):
            stopped(doc, live, as_json)
        if got.get("stops") is not None:
            stops = f"&n={got['stops']}"
        if got.get("quit"):
            raise RuntimeError("just-doc was stopped")
        if got.get("error"):
            raise RuntimeError(not_shown(doc, got["error"]))
    if live:
        read_live(doc, as_json, only_open=True)
    else:
        read(doc, as_json, only_open=True)
    # a just-doc of another version, which could not be updated while this waited
    update_later(url)


def stopped(doc, live, as_json):
    """End a --wait that the author stopped with Q: say so and that nothing was handed over, exit status 3."""
    read_cmd = f"just-doc {shlex.quote(str(doc))}{' --live' if live else ''} --read"
    message = (f"{doc.name}: the author stopped the wait; nothing was handed over. Carry on without waiting; "
               f"the comments stay in the file ({read_cmd}). Do not start the wait again unless the author asks.")
    if as_json:
        print(json.dumps({"stopped": True, "handed_over": False, "document": doc.name, "message": message}))
    else:
        print(message)
    sys.exit(3)


def open_doc(doc, port, window, live=False, quiet=False):
    """Open ``doc`` as a tab of the running just-doc; start one in the background if none runs.

    The command returns once the tab is open: the just-doc is never this process (see detach).
    """
    if not live:
        shown_pdf(doc)
    url, _, started = server_url(port, start=True, needs=["live"] if live else [])
    opens = window and has_display()
    got = hand_over(url, doc, live, os.environ.get("HC_TERMINAL_ID") or None, opens=opens, checked=True)
    windows = got["windows"]
    # a window that is open loads it now: an error there (a broken file) is not kept from the assistant
    error = load_result(url, got["id"]) if got.get("connected") and got.get("id") else None
    if error:
        raise RuntimeError(not_shown(doc, error))
    if not quiet:
        how = "just-doc started in the background" if started else "new tab in the running just-doc"
        print(f"{doc.name}: {url}  ({how}{'' if live else ', comments -> ' + comments_path(doc).name})")
    if opens and not windows:
        open_window(url)
    return url


class Server(ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        exc = sys.exc_info()[1]
        # not a window or a command that went away in the middle of an answer
        if not isinstance(exc, ConnectionError):
            log(self.server_address[1], f"error in a request: {exc!r}")


def serve(doc, port, window, live=False, session=None, exact=False, locked=False, expect=False, saved=False):
    """Serve ``doc`` (None: no document yet) or hand it over to the just-doc that runs already.

    ``session``: tabs to open, from a just-doc that was updated (see restart) or from
    session_path (``saved``); ``exact``: on ``port`` only; ``locked``: the command that
    started this one holds the lock of the port (see restart). Its start, the tabs
    it restored and its end are written to the log (see log).
    """
    with contextlib.nullcontext() if locked else server_lock(port):
        server, tabs, url = _start(doc, port, window, live, session, exact, expect)
    if server is None:
        return
    port = server.server_address[1]
    dropped = getattr(tabs, "dropped", [])
    log(port, f"start: {VERSION}, {len(tabs.docs)} tab(s)" + (" restored" if session else "")
        + (f", dropped: {'; '.join(dropped)}" if dropped else "") + f", in {own_unit()}")
    threading.Thread(target=watch_remote, args=(tabs,), daemon=True).start()
    threading.Thread(target=tabs.keep_session, args=(port,), daemon=True).start()

    def thread_error(args):
        if not issubclass(args.exc_type, OSError):
            log(port, f"error in thread {args.thread.name if args.thread else '?'}: {args.exc_value!r}")
    threading.excepthook = thread_error

    def on_signal(sig, frame):
        if sig == signal.SIGHUP:
            # the terminal of a command that started it was closed: not a reason to stop
            log(port, "SIGHUP ignored")
            return
        tabs.exit_reason = signal.Signals(sig).name
        # a kill ends it as Ctrl+C does, so that its ssh forwards are closed too
        raise SystemExit(0)
    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGHUP, on_signal)
    try:
        # shutdown() (q y, a newer just-doc) ends it within 0.2 s
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        tabs.exit_reason = "SIGINT"
    except SystemExit:
        raise
    except BaseException as exc:
        tabs.exit_reason = f"error: {exc!r}"
        raise
    finally:
        # the port first, so that a newer just-doc can start on it at once (see restart), and the
        # windows are let go, to connect to that one; the ssh forwards after
        with tabs.changed:
            tabs.stopping = True
            tabs.changed.notify_all()
        server.server_close()
        log(port, f"exit: {tabs.exit_reason or 'unknown reason'}, {len(tabs.docs)} tab(s) kept in {session_path(port).name}")
        tabs.forwards.reap(everything=True)


def own_unit():
    """The systemd unit (or the cgroup) this process runs in, for the log: who stops it with what."""
    try:
        return Path("/proc/self/cgroup").read_text().strip().rsplit("/", 1)[-1] or "?"
    except OSError:
        return "?"


def window_comes(tabs, url, seconds=6):
    """After raise_window: open a window when none connects within ``seconds``.

    The window that was raised may be one that does not connect again (of a just-doc that
    was stopped with q, or of another one); the window opened earlier connects within a few
    seconds by itself.
    """
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if tabs.windows:
            return
        time.sleep(0.2)
    log(urllib.parse.urlsplit(url).port, f"the window that was raised did not connect in {seconds} s; opening one")
    open_window(url)


def _start(doc, port, window, live, session, exact, expect=False):
    """Listen on a free port with the tabs of serve, or hand ``doc`` over; return (server, tabs, url) or Nones."""
    terminal = os.environ.get("HC_TERMINAL_ID") or None
    # One just-doc serves all open documents: the first command starts it, and every later
    # command hands its document over to it as a new tab and returns.
    first = port or PORT
    for candidate in range(first, first + (1 if exact else 20)):
        url = f"http://127.0.0.1:{candidate}/"
        try:
            server = Server(("127.0.0.1", candidate), make_handler(tabs := Tabs()))
        except OSError:
            if doc is None:
                # a just-doc runs there already (one started at the same moment): nothing more to do
                try:
                    if ask(url + "api/tabs", timeout=2).get("app") == "just-doc":
                        return None, None, url
                except Exception:  # noqa: BLE001
                    pass
                continue
            got = hand_over(url, doc, live, terminal)
            if got is None:
                continue
            windows = got["windows"]
            print(f"{doc.name}: new tab in the running just-doc, {url}")
            if window and not windows:
                open_window(url)
            return None, None, url
        if session:
            tabs.dropped = tabs.restore(session)
        if doc is None:
            print(f"{url}  (Ctrl+C to stop)")
        else:
            tabs.open(doc, live, terminal)
            print(f"{doc.name}: {url}  ({'live' if live else 'comments -> ' + comments_path(doc).name}, Ctrl+C to stop)")
        if (window and has_display()) or expect:
            # a command right after this one counts the window as open while it starts (or connects again)
            tabs.opening = time.monotonic() + 20
        # a window of a just-doc that stopped stays open and connects again by itself (restored
        # tabs); it is raised, and a new one opened when it does not connect
        if window and has_display():
            if session and raise_window():
                threading.Thread(target=window_comes, args=(tabs, url), daemon=True).start()
            else:
                open_window(url)
        return server, tabs, url
    if exact:
        log(first, "start failed: the port is in use")
    sys.exit("no free port found")


def raise_window():
    """Bring the just-doc window to the front on Hyprland; return whether it was found.

    The window is known by its title, which ends in "– just-doc".
    """
    if not shutil.which("hyprctl"):
        return False
    try:
        res = subprocess.run(["hyprctl", "clients", "-j"], capture_output=True, text=True, timeout=5)
        found = [c for c in json.loads(res.stdout) if c.get("title", "").endswith("– just-doc")]
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return False
    if not found:
        return False
    # the one that had the focus last
    address = min(found, key=lambda c: c.get("focusHistoryID", 0))["address"]
    for cmd in (f'hl.dsp.focus({{ window = "address:{address}" }})',   # Hyprland with a Lua config
                f"focuswindow address:{address}"):                     # older Hyprland
        try:
            res = subprocess.run(["hyprctl", "dispatch", cmd], capture_output=True, text=True, timeout=5)
        except (OSError, subprocess.TimeoutExpired):
            return False
        if res.returncode == 0 and "error" not in (res.stdout + res.stderr).lower():
            return True
    return False


def fail(message):
    """End a --hc-terminal that found nothing: a short message on stderr and status 1."""
    print(f"just-doc: {message}", file=sys.stderr)
    sys.exit(1)


def hc_list(terminal, port):
    """Print every document of the hc terminal ``terminal``, newest first, one JSON object per line.

    Each has id, name, path, live, file, time (epoch seconds) and the port of its
    just-doc. Exits with status 1 and a short message when there is none.
    """
    first = port or PORT
    found = []
    for candidate in range(first, first + 20):
        try:
            got = ask(f"http://127.0.0.1:{candidate}/api/latest?t={urllib.parse.quote(terminal)}&list=1", timeout=10)
        except Exception:  # noqa: BLE001
            continue
        found += [{**doc, "port": candidate} for doc in got.get("docs", [])]
    if not found:
        fail(f"no open document from terminal {terminal}")
    for doc in sorted(found, key=lambda d: -d["time"]):
        print(json.dumps(doc, ensure_ascii=False))


def hc_terminal(terminal, port, window=True, as_print=False, doc_id=None):
    """Show the document that the hc terminal ``terminal`` opened or changed last, and raise the window.

    With ``doc_id`` show that document of the terminal instead.

    With ``as_print`` only print where it is, as JSON: the port of its just-doc
    and its id, name, path, whether it is live, its file time and its address
    there. Exits with status 1 and a short message when no running just-doc has
    a document from that terminal.
    """
    first = port or PORT
    for candidate in range(first, first + 20):
        url = f"http://127.0.0.1:{candidate}/"
        try:
            if as_print:
                got = ask(f"{url}api/latest?t={urllib.parse.quote(terminal)}"
                          + (f"&id={urllib.parse.quote(doc_id)}" if doc_id else ""), timeout=10)
                got["url"] = (f"/live/{got['id']}/{urllib.parse.quote(got['name'])}" if got["live"]
                              else f"/view?d={got['id']}")
                print(json.dumps({"port": candidate, **got}, ensure_ascii=False))
                return
            state = answers(url)
            if state is None:
                continue
            # a just-doc of another version is updated first, as the other commands do
            current(url, state)
            got = ask(url + "api/focus", {"terminal": terminal, **({"id": doc_id} if doc_id else {})}, timeout=10)
        except Exception:  # noqa: BLE001
            continue
        if window and not got["windows"]:
            open_window(url)
        elif window:
            raise_window()
        print(f"{got['name']}: {url}")
        return
    fail(f"no open document {doc_id} from terminal {terminal}" if doc_id else f"no open document from terminal {terminal}")


def machine_target(name):
    """Return the ssh target of the hc machine ``name`` and its settings from the config file.

    The config file decides first, then ``hc machine ls``; otherwise the name is the target.
    """
    if not name or name.startswith("-"):
        raise ValueError(f"not a machine name: {name!r}")
    conf = config().get("machines", {}).get(name, {})
    if conf.get("target"):
        return conf["target"], conf
    if shutil.which("hc"):
        try:
            out = subprocess.run(["hc", "machine", "ls"], capture_output=True, text=True, timeout=5).stdout
            for m in json.loads(out).get("machines", []):
                if m.get("name") == name and not m.get("via") and m.get("target"):
                    return m["target"], conf
        except (OSError, ValueError, subprocess.TimeoutExpired):
            pass
    return name, conf


def local_just_doc(port):
    """Return the address of the just-doc that runs here; start one without a window if none does."""
    try:
        return server_url(port, start=True, needs=["remote"])[0]
    except RuntimeError as exc:
        fail(f"could not start just-doc: {exc}")


def hc_remote_list(terminal, machine):
    """Print the documents of the terminal ``terminal`` on the machine ``machine`` (as ``hc_list`` does there), with "machine" added."""
    try:
        target, conf = machine_target(machine)
    except ValueError as exc:
        fail(str(exc))
    there = conf.get("just-doc", 'PATH="$HOME/.local/bin:$PATH" just-doc')
    cmd = ssh_command() + ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", target,
                           f"{there} --hc-terminal {shlex.quote(terminal)} --list"]
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as exc:
        fail(f"ssh {target}: {exc}")
    if res.returncode == 255:
        fail(f"ssh {target}: " + (res.stderr.strip().splitlines() or ["failed"])[-1])
    docs = []
    for line in res.stdout.splitlines():
        try:
            docs.append({**json.loads(line), "machine": machine})
        except ValueError:
            continue
    if not docs:
        fail(f"no open document from terminal {terminal} on {machine}")
    for doc in docs:
        print(json.dumps(doc, ensure_ascii=False))


def hc_remote(terminal, machine, port, window=True, doc_id=None):
    """Show the document (live page or PDF) that the hc terminal ``terminal`` of the machine ``machine`` opened or changed last.

    The just-doc there is asked over ssh (``--hc-terminal ID --print``); its document
    comes through an ssh forward into a tab of the window here. With ``doc_id`` it is
    that document (its id there, from ``--list``) instead of the latest one.
    """
    try:
        target, conf = machine_target(machine)
    except ValueError as exc:
        fail(str(exc))
    there = conf.get("just-doc", 'PATH="$HOME/.local/bin:$PATH" just-doc')
    cmd = ssh_command() + ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", target,
                           f"{there} --hc-terminal {shlex.quote(terminal)} --print"
                           + (f" --doc {shlex.quote(doc_id)}" if doc_id else "")]
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as exc:
        fail(f"ssh {target}: {exc}")
    if res.returncode == 255:
        fail(f"ssh {target}: " + (res.stderr.strip().splitlines() or ["failed"])[-1])
    try:
        got = json.loads(res.stdout.strip().splitlines()[-1])
    except (IndexError, ValueError):
        fail(f"no open document from terminal {terminal} on {machine}")
    url = local_just_doc(port)
    info = {"machine": machine, "port": got["port"], "id": got["id"], "name": got["name"],
            "path": got["path"], "file": got.get("file"), "live": bool(got.get("live")),
            "terminal": terminal, "root": got.get("root")}
    try:
        state = ask(url + "api/remote", info, timeout=90)
    except (OSError, RuntimeError) as exc:
        fail(str(exc))
    if window and not state["windows"]:
        open_window(url)
    elif window:
        raise_window()
    print(f"{machine}: {got['name']}: {url}")


def show(port, window):
    """Print the documents of every running just-doc; open a window for one that has none.

    With none running, start one with the tabs the just-doc of ``port`` had when it
    stopped (see session_path), and open its window; with none saved, exit with status 1.
    """
    first, found = port or PORT, False
    for candidate in range(first, first + 20):
        url = f"http://127.0.0.1:{candidate}/"
        state = answers(url)
        if state is None:
            continue
        found = True
        opens = window and not state["windows"]
        print(f"{url}  ({'no window, opening one' if opens else 'its window is open' if state['windows'] else 'no window'})")
        for tab in state["tabs"]:
            print(f"  {tab['path']}")
        if opens:
            open_window(url)
    if found:
        return
    if not any(e.get("remote") or Path(e.get("path", "")).is_file() for e in load_session(first) if isinstance(e, dict)):
        sys.exit("no just-doc is running and none with documents was before; start one with: just-doc FILE")
    url, state, started = server_url(port, start=True, window=window and has_display())
    print(f"{url}  (started again with the tabs it had: {len(state['tabs'])})")
    for tab in state["tabs"]:
        print(f"  {tab['path']}")
    if not started and window and not state["windows"]:
        open_window(url)


def synctex_problem(doc):
    """Say why SyncTeX cannot be used for ``doc``, or return None when it can."""
    if not shutil.which("synctex"):
        return "the synctex program was not found"
    if not any(doc.with_suffix(ext).exists() for ext in (".synctex.gz", ".synctex")):
        return f"no {doc.stem}.synctex.gz next to the PDF (compile with -synctex=1)"
    return None


def synctex_edit(doc, page, x, y):
    """Return the TeX ``(file, line)`` at a point of a PDF page (in points), or None."""
    if synctex_problem(doc):
        return None
    res = subprocess.run(["synctex", "edit", "-o", f"{page}:{x:.2f}:{y:.2f}:{doc.name}"], cwd=doc.parent,
                         capture_output=True, text=True)
    name = line = None
    for row in res.stdout.splitlines():
        if row.startswith("Input:") and name is None:
            name = os.path.normpath(row[6:])
        elif row.startswith("Line:") and line is None:
            line = row[5:]
    return (name, line) if name and line else None


def install_desktop():
    """Write a .desktop file, so file managers offer just-doc under "Open with"."""
    if not sys.platform.startswith("linux"):
        sys.exit("--install-desktop works on Linux only")
    # quoted and escaped as the Exec key of the desktop entry specification asks
    exe = re.sub(r'(["`$\\])', r"\\\1", os.path.abspath(sys.argv[0])).replace("\\", "\\\\").replace("%", "%%")
    folder = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share") / "applications"
    folder.mkdir(parents=True, exist_ok=True)
    out = folder / "just-doc.desktop"
    out.write_text(
        "[Desktop Entry]\n"
        "Type=Application\n"
        "Name=just-doc\n"
        "Comment=Highlight and comment a PDF, a markdown or an HTML file\n"
        f'Exec="{exe}" %f\n'
        "Terminal=false\n"
        "Categories=Office;Viewer;\n"
        "MimeType=application/pdf;text/markdown;text/x-markdown;text/html;\n",
        encoding="utf-8",
    )
    if shutil.which("update-desktop-database"):
        subprocess.run(["update-desktop-database", str(folder)], check=False)
    print(out)


def source_line(doc, rect, centre=False):
    """Map a highlight to ``file:line`` in the TeX source via SyncTeX, if available.

    A text highlight is looked up at its start, a rectangle at its centre.
    """
    if synctex_problem(doc):
        return None
    x = rect["x"] + (rect["w"] / 2 if centre else 2)
    found = synctex_edit(doc, rect["p"], x, rect["y"] + rect["h"] / 2)
    return f"{found[0]}:{found[1]}" if found else None


def synctex_view(doc, tex, line):
    """Return the place in the PDF of a source line as a rectangle (page, x, y, w, h in points).

    Raises RuntimeError, with the reason, when SyncTeX does not find it.
    """
    problem = synctex_problem(doc)
    if problem:
        raise RuntimeError(problem)
    res = subprocess.run(["synctex", "view", "-i", f"{line}:0:{tex}", "-o", doc.name], cwd=doc.parent,
                         capture_output=True, text=True)
    got = {}
    for row in res.stdout.splitlines():
        key, _, value = row.partition(":")
        if key in ("Page", "h", "v", "W", "H") and key not in got:
            got[key] = float(value)
    if len(got) < 5:
        raise RuntimeError(f"SyncTeX found no place for {tex.name}:{line}")
    # v is the baseline, so the box goes from v - H to v
    return {"p": int(got["Page"]), "x": round(got["h"], 2), "y": round(got["v"] - got["H"], 2),
            "w": round(got["W"], 2), "h": round(got["H"], 2)}


def open_source(doc, page, x, y):
    """Open the TeX source of a PDF point in the editor of JUST_DOC_EDITOR; return ``(file, line)``.

    %f and %l in the command are the file and the line. Raises RuntimeError with the reason.
    """
    command = os.environ.get("JUST_DOC_EDITOR")
    if not command:
        raise RuntimeError("JUST_DOC_EDITOR is not set (the editor command, with %f and %l)")
    problem = synctex_problem(doc)
    if problem:
        raise RuntimeError(problem)
    found = synctex_edit(doc, page, x, y)
    if not found:
        raise RuntimeError("SyncTeX found no source for this place")
    name = str(doc.parent / found[0])
    cmd = [arg.replace("%f", name).replace("%l", found[1]) for arg in shlex.split(command)]
    try:
        subprocess.Popen(cmd, cwd=doc.parent, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, start_new_session=True)
    except OSError as exc:
        raise RuntimeError(f"could not start the editor: {exc}") from exc
    return name, found[1]


def forward(doc, tex, line, port, window):
    """Show the place of a source line in the window; start just-doc or open the tab if needed."""
    problem = None
    try:
        spot = synctex_view(doc, tex or doc.with_suffix(".tex"), line)
    except RuntimeError as exc:
        spot, problem = None, str(exc)
        print(problem, file=sys.stderr)
    found = running(doc, port)
    if found:
        url = found[0]
        if window and not found[2]:
            open_window(url)
    else:
        url = open_doc(doc, port, window, quiet=True)
    if spot:
        ask(url + "api/goto", {"path": str(doc), **spot})
        print(f"{doc.name}: p. {spot['p']}")
    if problem:
        sys.exit(1)


class PageText(HTMLParser):
    """Collect the letters and digits of the text of an HTML page, each with its line.

    The tags, their attributes, scripts, styles and the title are left out.
    """

    def __init__(self):
        super().__init__()
        self.chars, self.lines, self.skip = [], [], 0

    def handle_starttag(self, tag, attrs):
        self.skip += tag in ("script", "style", "title")

    def handle_endtag(self, tag):
        if tag in ("script", "style", "title") and self.skip:
            self.skip -= 1

    def handle_data(self, data):
        if self.skip:
            return
        line = self.getpos()[0]
        for ch in data:
            if ch == "\n":
                line += 1
            elif ch.isalnum():
                self.chars.append(ch.lower())
                self.lines.append(line)


def source_lines(doc, annots):
    """Find the line of each comment's text in the markdown or HTML file ``doc``.

    Only letters and digits are compared, so the markup, the line breaks and
    the hyphenation of the PDF do not matter. A text that occurs more than
    once gets the line of its first occurrence and a note.
    """
    text = doc.read_text(encoding="utf-8")
    if doc.suffix.lower() in HTML:
        page = PageText()
        page.feed(text)
        page.close()
        chars, lines = page.chars, page.lines
    else:
        chars, lines = [], []
        for number, row in enumerate(text.splitlines(), 1):
            for ch in row:
                if ch.isalnum():
                    chars.append(ch.lower())
                    lines.append(number)
    body = "".join(chars)
    for a in annots:
        # a point has no text of its own: the line above it stands in
        key = "".join(ch.lower() for ch in a["text"] or a.get("near", "") if ch.isalnum())[:80]
        at = body.find(key) if len(key) > 2 else -1
        if at < 0:
            a["source"] = None
            continue
        count = body.count(key)
        a["source"] = f"{doc.name}:{lines[at]}" + (f" (first of {count} places)" if count > 1 else "")


def is_open(a):
    """Whether the comment waits for a reply: not done, and the author spoke last."""
    replies = a.get("replies", [])
    return not a.get("done") and (not replies or not replies[-1].get("from"))


def read(doc, as_json, only_open=False):
    annots = load_comments(doc)["annots"]
    if is_converted(doc):
        source_lines(doc, annots)
    else:
        for a in annots:
            a["source"] = source_line(doc, a["rects"][0], centre=a.get("kind") in ("box", "pin"))
    for a in annots:
        a["open"] = is_open(a)
    shown = [a for a in annots if a["open"] or not only_open]
    if as_json:
        print(json.dumps(shown, ensure_ascii=False, indent=1))
        return
    for a in shown:
        i = a["n"]
        where = f"p. {a['rects'][0]['p']}" + (f"  {a['source']}" if a["source"] else "")
        kind = {"box": "area", "strike": "delete", "pin": "point"}.get(a.get("kind"), "text")
        text = a["text"] or "(no text inside)"
        if a.get("kind") == "pin":
            r = a["rects"][0]
            text = f"at x {r['x']:.0f}, y {r['y']:.0f} pt, under the line «{a.get('near') or '?'}»"
        if a.get("change") is not None and not a["text"]:
            kind, text = "removed", a["change"]
        where += "  (done)" if a.get("done") else "" if a["open"] or only_open else "  (answered)"
        print(f"[{i}] {where}\n    {kind + ':':<8} {text}\n    comment: {a['comment'] or '(none)'}")
        if a.get("change") is not None and a["text"]:
            print(f"    (a comment on a change: before it, the text was: {a['change'] or '(nothing, it is new)'})")
        if a.get("was") is not None:
            print(f"    (the text was changed after the comment; it was: {a['was']})")
        if a.get("lost"):
            print("    (the text is no longer found in the document; the page is the old one)")
        for r in a.get("replies", []):
            print(f"    reply ({r.get('from') or 'author'}): {r['text']}")
        seen = a.get("seen", [])
        if a["open"] and len(seen) > 1 and stamp_key(spoke_at(a)) <= stamp_key(seen[-2]):
            print("    (shown to you before and not answered)")
        print()
    if only_open:
        print(f"{len(shown)} open comment(s), {len(annots) - len(shown)} done or answered ({doc.name} --read shows all)")
        print(f'Answer:  just-doc {doc.name} --reply N "text" [--done N] --from NAME   then  just-doc {doc.name} --wait')
        print("How this works:  just-doc --guide")
    else:
        print(f"{len(annots)} comment(s) in {comments_path(doc).name}")


def scene_text(scene):
    """Return the part and the point of a comment pinned to a model in a <jd-scene>: ``part: housing  at (12.3, 4.5, 8) mm``."""
    point = ", ".join(f"{float(v):.5g}" for v in scene.get("point") or [])
    unit = f" {scene['units']}" if scene.get("units") else ""
    return f"part: {scene.get('part') or '?'}  at ({point}){unit}"


def anchor_text(a):
    """Return where a comment of a live page sits: the id, data-src and selector of its element, and for a point of a model its part and point."""
    anchor = a.get("anchor") or {}
    parts = [f"#{anchor['id']}" if anchor.get("id") else "", anchor.get("src") or "",
             "" if anchor.get("id") else anchor.get("selector") or "",
             scene_text(anchor["scene"]) if anchor.get("scene") else ""]
    return "  ".join(p for p in parts if p) or "(no anchor)"


def read_live(doc, as_json, only_open=False):
    """Print the comments of the live page ``doc`` and its last answers, as --read does for a PDF.

    With ``only_open`` (for --wait) only the comments that wait for an answer.
    """
    annots = load_comments(doc, live=True)["annots"]
    for a in annots:
        a["open"] = is_open(a)
    shown = [a for a in annots if a["open"] or not only_open]
    rounds = load_answers(doc)["rounds"]
    last = rounds[-1] if rounds else None
    if as_json:
        print(json.dumps({"comments": shown, "answers": last}, ensure_ascii=False, indent=1))
        return
    for a in shown:
        where = anchor_text(a)
        where += "  (done)" if a.get("done") else "" if a["open"] or only_open else "  (answered)"
        kind = "element:" if a.get("kind") == "element" else "text:"
        text = a.get("text") or "(no text inside)"
        anchor = a.get("anchor") or {}
        if a.get("kind") in ("area", "pin"):
            pct = lambda v: f"{float(v):.0%}"
            box = f"<{anchor.get('tag') or 'element'}>"
            if a["kind"] == "area":
                x0, y0, x1, y1 = (anchor.get("rect") or [0, 0, 1, 1])[:4]
                kind, text = "area:", f"on {box}, from ({pct(x0)}, {pct(y0)}) to ({pct(x1)}, {pct(y1)}) of its box"
            else:
                x, y = (anchor.get("at") or [0.5, 0.5])[:2]
                kind, text = "pin:", f"on {box}, at ({pct(x)}, {pct(y)}) of its box"
            if a.get("text"):
                text += f"; its text: {a['text']}"
        if a.get("change") is not None and not a.get("text"):
            kind, text = "removed:", a["change"]
        scene = (a.get("anchor") or {}).get("scene")
        if scene:
            normal = ", ".join(f"{float(v):.4g}" for v in scene.get("normal") or [])
            kind, text = "surface:", f"a point on the surface of a 3D model, normal ({normal})"
        print(f"[{a['n']}] {where}\n    {kind:<8} {text}\n    comment: {a.get('comment') or '(none)'}")
        if a.get("change") is not None and a.get("text"):
            print(f"    (a comment on a change: before it, the text was: {a['change'] or '(nothing, it is new)'})")
        anchor = a.get("anchor") or {}
        if anchor.get("id") and anchor.get("selector"):
            print(f"    selector: {anchor['selector']}")
        if a.get("detached"):
            print("    (detached: the element is no longer found in the page; the comment was made on an older version)")
        for r in a.get("replies", []):
            print(f"    reply ({r.get('from') or 'author'}): {r['text']}")
        seen = a.get("seen", [])
        if a["open"] and len(seen) > 1 and stamp_key(spoke_at(a)) <= stamp_key(seen[-2]):
            print("    (shown to you before and not answered)")
        print()
    if last:
        print(f"answers (round {last['round']}, {last['at']}):")
        print(json.dumps(last["answers"], ensure_ascii=False))
        print()
    if only_open:
        print(f"{len(shown)} open comment(s), {len(annots) - len(shown)} done or answered "
              f"({doc.name} --live --read shows all)")
        print(f'Answer:  just-doc {doc.name} --live --reply N "text" [--done N] --from NAME   '
              f"then  just-doc {doc.name} --live --wait")
        print("How this works:  just-doc --guide")
    else:
        print(f"{len(annots)} comment(s) in {comments_path(doc, True).name}"
              + ("" if last else f"; no answers yet in {answers_path(doc).name}"))


def main():
    ap = argparse.ArgumentParser(prog="just-doc", description="Highlight and comment a PDF, a markdown or an HTML file; comments are saved as JSON.")
    ap.add_argument("pdf", type=Path, metavar="file", nargs="?", help="a PDF, a markdown or an HTML file, or a picture; without it, the documents that are open are listed, "
                    "or with no just-doc running, it is started again with the documents it had")
    ap.add_argument("--read", action="store_true", help="print the comments instead of opening the PDF")
    ap.add_argument("--json", action="store_true", help="with --read or --wait: print JSON")
    ap.add_argument("--wait", action="store_true",
                    help="open the file, wait for Ctrl+Enter in the window, then print the comments")
    ap.add_argument("--timeout", type=float, default=0, metavar="SECONDS",
                    help="with --wait: give up after this time (exit status 2); the default is to wait without end. "
                         "Exit status 3: the author pressed Q in the window, nothing was handed over")
    ap.add_argument("--guide", action="store_true",
                    help="print how a coding assistant reviews a document with you through just-doc")
    ap.add_argument("--install-desktop", action="store_true",
                    help='add just-doc to "Open with" in file managers (Linux); default programs stay as they are')
    ap.add_argument("--reply", nargs=2, action="append", metavar=("N", "TEXT"),
                    help="add a reply to comment N (its number in --read and in the window, or its id); can be given several times")
    ap.add_argument("--done", action="append", metavar="N", default=[],
                    help="mark comment N as done: its highlight fades and leaves at the next Ctrl+Enter; can be given several times")
    ap.add_argument("--from", dest="name", default="reply", metavar="NAME", help="with --reply: the name on the reply")
    ap.add_argument("--line", type=int, metavar="N",
                    help="show the place of line N of the TeX source in the PDF (SyncTeX); opens the file if it is not open")
    ap.add_argument("--tex", type=Path, metavar="FILE",
                    help="with --line: the TeX file of that line (default: the .tex next to the PDF)")
    ap.add_argument("--export", action="store_true", help="write <name>.commented.pdf with the comments inside")
    ap.add_argument("--live", action="store_true",
                    help="show an HTML file as it is, with its scripts running, instead of as a PDF (a picture is always shown so); its comments are kept in <name>.live.comments.json")
    ap.add_argument("--hc-terminal", metavar="ID",
                    help="bring the window to the front with the document that was opened or changed last "
                         "from this hc terminal (the HC_TERMINAL_ID of the shell that opened it)")
    ap.add_argument("--hc-machine", metavar="NAME", default="",
                    help="with --hc-terminal: the hc machine of the terminal (empty: this one); its document (PDF or live page) is "
                         "shown here through ssh")
    ap.add_argument("--print", dest="as_print", action="store_true",
                    help="with --hc-terminal: only print where the document is, as JSON (exit status 1: none)")
    ap.add_argument("--list", dest="as_list", action="store_true",
                    help="with --hc-terminal: print every document of the terminal, newest first, one JSON object per line "
                         "(id, name, path, live, file, time, port; also machine with --hc-machine; exit status 1: none)")
    ap.add_argument("--doc", metavar="ID", help="with --hc-terminal: show the document with this id (from --list) instead of the latest one")
    ap.add_argument("--shot", metavar="OUT.png",
                    help="save a picture of an HTML page as it looks live (with its scripts, /_lib/ served), "
                         "for an assistant to check the page before showing it; opens no window")
    ap.add_argument("--size", default="1500x900", metavar="WxH", help="with --shot: the size of the window (default 1500x900)")
    ap.add_argument("--port", type=int, default=0, help=f"port (default: {PORT})")
    ap.add_argument("--no-window", action="store_true", help="start the server only")
    args = ap.parse_args()
    if args.guide:
        print(GUIDE, end="")
        guide_read(mark=True)
        return
    if args.hc_terminal:
        if args.as_list:
            if args.hc_machine:
                hc_remote_list(args.hc_terminal, args.hc_machine)
            else:
                hc_list(args.hc_terminal, args.port)
        elif args.hc_machine and not args.as_print:
            hc_remote(args.hc_terminal, args.hc_machine, args.port, not args.no_window, args.doc)
        else:
            hc_terminal(args.hc_terminal, args.port, not args.no_window, args.as_print, args.doc)
        return
    if args.install_desktop:
        install_desktop()
        return
    if args.pdf is None:
        if args.reply or args.done or args.wait or args.read or args.export or args.line is not None:
            ap.error("the file is missing")
        show(args.port, not args.no_window)
        return
    if args.tex and args.line is None:
        ap.error("--tex needs --line")
    doc = args.pdf.resolve()
    if not doc.is_file():
        sys.exit(f"not found: {doc}")
    if cannot_show(doc):
        sys.exit(cannot_show(doc))
    if is_picture(doc):
        # a picture is always shown live
        if args.export:
            ap.error("a picture cannot be exported; its comments are printed with --read")
        args.live = True
    if args.live and doc.suffix.lower() not in HTML + PICTURES:
        ap.error("--live shows an HTML file or a picture")
    if args.live and args.export:
        ap.error("a live page cannot be exported; leave out --live")
    if args.shot and doc.suffix.lower() not in HTML + PICTURES:
        ap.error("--shot takes an HTML file or a picture")
    try:
        if args.shot:
            shot(doc, args.shot, args.size)
        elif args.export:
            out, count = export(doc)
            print(f"{count} annotation(s) -> {out}")
        elif args.line is not None:
            forward(doc, args.tex.resolve() if args.tex else None, args.line, args.port, not args.no_window)
        elif args.reply or args.done:
            reply(doc, args.reply or [], args.done, args.name, args.port, args.live)
        elif args.wait:
            wait(doc, args.port, not args.no_window, args.json, args.timeout, args.live)
        elif args.read:
            error = window_error(doc, args.port, args.live)
            if error:
                print(not_shown(doc, error) + "\n", file=sys.stderr if args.json else sys.stdout)
            read_live(doc, args.json) if args.live else read(doc, args.json)
        else:
            open_doc(doc, args.port, not args.no_window, args.live)
    except RuntimeError as exc:
        sys.exit(str(exc))
    if args.wait or args.read:
        note = guide_read()
        if note:
            print(note, file=sys.stderr if args.json else sys.stdout)


if __name__ == "__main__":
    main()
