# DescribeMe

A tiny, standalone web app that generates screen-reader-friendly extended
descriptions of STEM lecture slides using Claude. Upload one or more slide
images, click **Describe all**, and get back semantic HTML (with MathML for
equations) ready to embed next to each slide.

The whole thing is static HTML/CSS/JS — no build step, no backend. It calls
the MIT Parley API (an Anthropic-API-compatible proxy) or the Anthropic
API itself directly from your
browser using an API key you supply, and is designed to be hosted for free on
GitHub Pages.

## Using it

**First run.** A one-time setup screen asks for your API key — MIT Parley
or Anthropic; the key's own prefix picks which API is called — how
long to remember it (this tab only, this device, or not at all — the
default), and a starting **Model**, listed cheapest to most expensive with a
live per-slide cost estimate next to each:

- **Claude Haiku 4.5** — fastest and cheapest; fine for simple slides.
- **Claude Sonnet 5** — sharper on dense equations and smaller text; the
  default.
- **Claude Opus 5** — most thorough; best for crowded, multi-part figures.

The estimate is computed from per-model rates recorded in `app.js` (taken
from Parley's published pricing — update them there if pricing changes),
for a typical image and description length. It's a rough estimate, **not a
budgeting tool**. All of this (plus the **Description verbosity**
slider — Concise / Standard / Detailed, and a collapsible **System prompt
used** view showing the exact prompt text for the current verbosity) stays
reachable afterward from the gear icon in the header, which opens the same
fields in a settings dialog.

**The workspace** is two panes: a **Slides** rail on the left, and the
selected slide's image plus its description on the right.

1. Drop slide images anywhere in the workspace (or use the rail's **Add**
   menu: **Slide images or transcripts**, **A folder of segments**, or
   **Frames from a video**) —
   PNG, JPEG, WebP, or GIF, as many as the lecture needs. Large images are resized
   (and oversized files re-encoded) in your browser before upload, so
   original file size barely matters — anything up to 50 MB is accepted.

   Uploads can carry timestamps and transcripts through their names. An
   image named `<stem>_HH-MM-SS.<ext>` (the exact convention **From
   video**'s captures use) is treated as a frame from `<stem>` at that
   time: it gets the timestamped `<figure>` caption in the export, and if a
   caption file named `<stem>.srt` is dropped in with the images — before
   or after them, order doesn't matter, and it takes no batch slot — the
   transcript from the minute around each image's timestamp is attached as
   context for its description, exactly as with dialog captures. So a whole
   lecture round-trips: capture frames, export, and later re-upload the
   images plus the `.srt` with everything still lining up.

   **A folder of segments** comes in at once: from the rail's **Add** menu,
   **Pick a folder of segments** on the empty workspace, or a folder dragged
   onto the page. One lecture or a whole module, its subfolders included.
   Its slides sort into segments by name (`Cronin_S4_00-06-29.png` is
   Cronin S4 at 6:29) and each segment's into time order; a folder's
   slides with no timestamp in their names take the folder as their
   segment. Transcripts pair by name as above, and anything else the
   folder holds is left out and counted. With more than one segment, the
   rail shows a heading per segment (its slide count and how many are
   approved) that folds it open and shut; a slide moves only within its
   own segment, and the detail pane gives its place in it ("Cronin_S4 ·
   Slide 2 of 3"). **Describe all** runs every segment — see "Making the
   API calls efficient" below.

   Or use **From video** (in the header, or right on the empty workspace's
   splash screen) to pull slides out of a lecture
   recording: pick a video file from this computer, scrub to a slide, and
   **Capture frame** adds it to the batch named `<video>_HH-MM-SS.jpg` after
   the point it came from. **Capture & describe** does the same and starts
   describing it immediately, and **Capture & OCR** starts it in text/math
   transcription mode instead — the same OCR mode as the workspace button,
   for title and bullet slides spotted right in the player. Playback speed (up to 3×) and volume sit under
   the scrub bar — speed in particular makes skimming a long lecture for the
   next slide much quicker. **Add transcript (.srt)** optionally attaches
   the lecture's caption file — it must be named like the video, which is
   what pairs them — and from then on each captured frame carries the
   transcript from the minute around its timestamp. That excerpt rides along
   with the describe request as context, so the description uses the
   lecturer's own terminology instead of guessing at axis labels and
   abbreviations; the prompt forbids adding anything from the transcript
   that is not visible on the slide. Like the video, the transcript never
   leaves the browser and goes when the video does — only the
   per-frame excerpts persist, saved with their slides. The timestamp is
   kept with the slide and shows
   up again in the export (see step 8). The video is read straight off your
   disk through a `blob:` URL and is never uploaded and never persisted — only the frames you capture
   become slides. Closing the dialog is stepping away, not finishing: the
   video stays loaded, paused where it was, with its transcript and crop,
   and the header's button reads **Back to video**, so you can look at a
   slide and return without choosing anything again. **Remove video** lets
   it go, as does choosing another or closing the page. **Pop out** moves
   the player into a window of its own, to see the video beside your
   slides or on a second screen: captures made there land in the page as
   usual. In Chrome and Edge that window stays on top (Document
   Picture-in-Picture); elsewhere it is an ordinary pop-up. Close it, or
   choose **Put back** or the header's **Bring video back**, and the video
   is in the page again, still loaded. Frames are grabbed at the same 1568px ceiling the API
   uses, which also keeps a batch of captures from bloating autosave.
2. Click **Describe all**. A progress card tracks the batch; you can **Stop**
   mid-run. Each rail row shows that slide's status, and clicking one selects
   it in the detail pane. The arrow buttons beside each row (or dragging a
   row) reorder the batch — review order, <kbd>←</kbd>/<kbd>→</kbd>
   navigation, and the export all follow the rail's order.
3. For a slide that is just on-screen text and math — a title, a section
   divider, a wall of bullets — **OCR text/math only** (next to **Describe this
   slide**) skips the narrative description entirely and returns a semantic
   transcription instead: headings, lists, and MathML for any equation. The
   slide stays in OCR mode for retries, **Shorter**, and model redos;
   **Describe this slide** or **More detail** switches it back to a
   narrative description.
4. For the selected slide, once described: read the rendered description,
   check **HTML source** for the raw markup, or use **Copy HTML** / **Copy
   text**. Equation markup is validated the moment a description lands —
   browsers render *something* even for misnested MathML (usually a
   scrambled stack a sighted reviewer skims past), so a structurally broken
   equation shows a warning naming the fix instead of hiding in plain
   sight. The check reruns live, so an edit that repairs the markup clears
   it.
5. **Edit** turns the description directly editable in place, with a
   formatting toolbar (bold, italic, heading level, lists) that applies to
   the selected text. **Indent** and **Outdent**, or <kbd>Tab</kbd> and
   <kbd>Shift</kbd>+<kbd>Tab</kbd> in a list item, make nested lists, with
   the nested list inside the item above it as valid HTML wants (the
   browser's own indent puts it straight inside the outer list). Tab does
   this only where an item can move, so everywhere else it leaves the
   editor as usual. **Quote** puts the paragraphs the cursor or selection is in
   into one `<blockquote>`, and takes it off again inside one. For structural fixes beyond what the toolbar covers —
   a list that should be a table, a paragraph that should be a heading —
   open **HTML source** and use **Edit source** to change the markup
   directly. Either way, saving runs the result back through the
   same sanitizer before it's kept, and pushes the previous version onto the
   undo stack. If a description needs more work instead, **More detail**,
   **Shorter**, **Text only** (for title or section-divider slides that are
   just on-screen text — skips the narrative description and returns a plain
   transcription instead), or **Redo with a stronger model** re-run just that
   slide with an adjusted prompt — the previous version is kept so **Undo
   revision** can restore it.

   **Discuss**, beside **Edit**, opens a conversation with Claude about the
   description, under the slide. Claude sees what the description was written
   from — the slide, the slide before it and its description, the transcript
   excerpt, the rules — and the description as it stands (**What Claude
   sees** says so). It answers questions without changing anything; asked for
   a change, it proposes a whole revised description, shown in full in the
   chat. **Preview** puts it in the description's place, **Compare** marks
   what it changes (struck through out, underlined in), and **Use this** puts
   it in: onto the undo stack, back to needing review, flagging the slides
   after it as any change does. More detail, Shorter and Text only are quick
   requests there, and the **Model** picker steps the conversation up to a
   stronger model. Each slide's conversation is saved with the project and
   the shared folder, never exported. Using a revision, or approving, closes
   the chat; **Discuss** opens it again.
6. **Approve & next** (or press <kbd>A</kbd>), at the foot of the
   description, marks the slide ready for export and jumps to the next
   unapproved one; on an approved slide it becomes **Un-approve**, beside the
   Approved tag. <kbd>←</kbd>/<kbd>→</kbd> move between slides at any time.
   Only approved slides go into the export.
7. Failed slides show the error inline with a **Retry** button; any slide can
   be removed from the batch with **Remove from batch**, in the **⋯** menu at
   the top right of its description, and **New batch**, in the
   rail's **⋯** menu, clears all of them to start over (always behind a confirm — the
   warning is sharper when descriptions would be lost).
8. **Export as .zip** combines every approved slide, in rail order, into a
   single `description.html` — one `<img src="/static/…">` (using each
   slide's original filename, unless resized — see below) followed by its
   description, ready to paste whole into a Studio HTML component under the
   video(s) it describes. The zip also includes each slide's image file
   under a `static/` folder, to upload into Studio's Files & Uploads under
   that same name so the reference resolves. **Resize to 800px wide**,
   next to the export button and on by default, downscales any exported
   image wider than that; narrower images are left untouched — untick it
   for full-resolution exports. PNGs stay lossless PNG; other
   formats re-encode as high-quality JPEG. This runs against each slide's
   original bytes, not whatever was resized for the API call.

   Where the browser has a Save dialog (Chrome, Edge), the zip, a learner
   download and a project file open it at the click, with the name filled in,
   so you pick the folder; elsewhere (Safari, Firefox) they download as
   usual. Cancelling saves nothing, and an export that fails takes back the
   empty file the dialog made.

   With more than one segment in the batch it is **Export all**: one zip
   with a folder per segment, each holding that segment's own
   `description.html` (its visuals numbered within it, and headed by the
   segment's name when the batch-name heading is on) and its own `static/`.
   Image names are unique across the whole export, since every segment's
   images go into the course's one Files & Uploads.

   Each slide's block is shaped for reading order: the `<h2>` title (with
   `tabindex="0"` so slide sections are keyboard-reachable), the opening
   summary paragraph, then the image, then the rest of the description — so
   a listener hears what the slide is before meeting it. A slide captured
   from a video gets its image in a `<figure>` whose `<figcaption>` reads
   *Slide in video at 4:32*, tying the timestamp to the image for a screen
   reader; uploaded slides get a plain `<img>`. The `<figure>` element is
   reserved for the slide image alone — any figure markup inside a
   description is unwrapped to paragraphs on the way out.

9. **For learners** makes one file a learner keeps, rather than a fragment
   for Studio: every approved visual and its description, in rail order,
   with the images built in. **It is behind a flag for now:** the button
   appears only when the address ends in `?learner-downloads`
   (`https://joemartis.github.io/DescribeMe/?learner-downloads`); without
   it, DescribeMe looks and behaves as it did before. Two formats:

   - **HTML** — the one to recommend. A complete page (`<h1>` batch name,
     `<h2>` per visual, its own restrictive CSP) that opens anywhere and
     works offline. Equations stay MathML, so a screen reader can move
     through them term by term, and the text reflows for zoom.
   - **PDF** — tagged, and passing PDF/UA-1 (checked with veraPDF in
     `regress18`). Built in the browser by `learner-pdf.mjs`, which typesets
     the same HTML with Typst compiled to WebAssembly. A PDF cannot carry
     MathML a screen reader will read, so each equation's alt text is a
     spoken reading generated locally by Speech Rule Engine (ClearSpeak) —
     "Delta G equals Delta H minus T Delta S" — never shown on the page and
     never written by the model. The slide images are artifacts, as they
     are `alt=""` in the HTML: the description after each is its text
     alternative. The typesetter, fonts and speech rules (`vendor/`, about
     14 MB over the network) load only when someone asks for a PDF.
   - **PDF, descriptions as alt text** — the same PDF with each visual's
     title and image only. The image is a Figure whose alt text is the
     description, read by a screen reader and not shown: one run of plain
     text, as alt text is, so headings, paragraphs and list items become
     sentences, a table is read row by row with each cell's column header,
     and equations are their spoken reading. Also PDF/UA-1 (`regress18`
     A4). For where a PDF of the slides is wanted with the descriptions
     carried in it; the other PDF keeps their structure and shows them.

   Numbering and resizing follow Settings, as for the zip. The heading-level
   and batch-heading settings do not apply: a page of its own always starts
   at `<h1>`.

**The quick page.** `quick.html` (`…/DescribeMe/quick.html`) is for an
author with one image and no batch: paste, drop or choose an image, pick a
description or Text & math only, **Describe**, then fix it in the same
editor the full app has and **Copy HTML** or **Copy text**. More detail,
Shorter and a stronger model describe it again, with Undo. It runs
`shared.js`, so the prompts, the image sent and the sanitising are the full
app's own, with no slide before it in view. A key, model and length kept by
the full app in this browser are used; a key typed there is used for the
visit and not kept, and nothing else is saved either: the page asks before
a new image clears a description, and before it is closed with one on it.

**One slide as a page.** **Download as a page**, in the **⋯** menu at the
top right of a description, makes a complete page for that one visual: its
title as the `<h1>`, the image built in, the description under it, with the
learner HTML's styles and CSP. For a long description an image elsewhere
links to. It does not wait for approval; the status line says when the
slide is not approved yet.

Nothing is uploaded to any server other than the API your key belongs to
(MIT Parley, or Anthropic for `sk-ant-` keys). There is
no backend for this site — GitHub Pages only serves the static files.

**Projects.** The folder icon in the header saves the current batch — slides,
descriptions, edits, approvals, and the batch name — to your browser's
IndexedDB, and lists every saved project so you can reopen one later, exactly
as you left it. Like everything else here it's client-side only: a saved
project lives in the browser it was saved in, and clearing the site's
browsing data deletes it. To hand a batch to someone else (or move it to
another machine), **Export** any saved project as a `.describeme.json` file
and use **Import a project file** on the other side — the file carries the
slides and descriptions, never your API key. Imported files are treated as
untrusted: every description in one is re-run through the same sanitizer as
model output before it's stored.

**Auto-save.** Separately from named projects, the current batch is quietly
autosaved to IndexedDB a moment after every change (and when the tab is
hidden or closed), and restored on the next load — an accidental refresh
mid-review no longer costs anything. **New batch** clears the autosave along
with the batch. Named projects are still the way to keep more than one batch
around, or to export one for someone else; the autosave only ever holds the
latest state of the current one, in this browser.

**Shared folders** (behind the `?learner-downloads` flag for now). In Chrome
or Edge, **Projects** can save a lecture into a folder the team shares
through a sync service such as Dropbox, so it can be handed from one person
to the next and is never lost with one browser's data. **Choose projects
folder** picks the shared folder once (Chrome remembers it, and may ask again
for permission); **Save current batch to folder** makes the batch a lecture
there, and **Open** brings one back. A lecture opened from the folder saves
there as you work, and the rail's **Save** saves there too. Projects saved
in the browser can be moved over with **Copy to folder**.

Each lecture is a subfolder: `project.json` (descriptions, approvals and
history, no images), `images/` (each image once, named by its SHA-256, so
re-saving rewrites nothing that has not changed), and `in-use.json` while
someone has it open. The model is hand-offs, not two people at once:
opening a lecture someone else has open says who and when, and every save
records an id and the save it was built on. A save that finds on disk a save
not descended from the one it last saw — a teammate's, or another tab's —
knows someone saved in between, stops saving automatically, and asks before
replacing their version; this browser's own saves, even ones a reload or a
closed tab missed, are recognised as its own. Everything read from the folder goes through the same
validation and sanitizing as an imported project file. DescribeMe itself
still uploads nothing; the sync service moves the files.

## Making the API calls efficient

A few things keep batches fast and cheap:

- **Client-side image downscaling.** Images are resized in-browser (via
  `<canvas>`) to at most 1568px on the long edge before upload — Claude
  downsamples larger images internally anyway, so sending them at full
  resolution only adds tokens and upload time without improving the
  description. Small images are sent unmodified — unless the file's payload
  would exceed the API's ~5 MB per-image cap (say, a many-frame GIF), in
  which case it's re-encoded as JPEG at the same dimensions instead of
  being rejected.
- **One segment at a time per lane, three lanes.** A segment is one
  recording's slides, read from the file name (`Cronin_S4` for
  `Cronin_S4_00-06-29.png`); slides with no timestamp in their names are one
  segment. Within a segment, slides are described one after another in rail
  order, and up to 3 segments run side by side — fast across a folder of
  segments without firing everything at once.
- **The previous slide in view.** Lecture media often exports one graph
  several times as it builds up. Each slide but a segment's first is sent
  with the slide before it and that slide's finished description, and the
  prompt's `PREVIOUS_VISUAL_RULES` say what to do with them: the same graph
  with a change keeps its title, names the graph in one sentence and
  describes only the change; an unchanged one is "Same as the previous
  visual."; anything else gets a full description. A transcription
  (Text & math) goes alone, as it always did.
- **Identical slides are not sent.** A slide whose image is byte-for-byte the
  one before it in its segment gets "Same as the previous visual." with no
  request. Refining it (Shorter, More detail, a stronger model) does send it.
- **A changed previous slide is flagged.** Each description records a
  fingerprint of the slide it was written with in view — its image, and its
  description unless the two images were the same (`contextFrom`). When that
  slide is edited, redone, removed or replaced, the rail row and the pane say
  to check this one, with Describe again. The fingerprints, not slide ids,
  identify it, so saved projects and project files keep it across a reload.
- **Automatic retry with backoff.** Rate-limit (429) and server (5xx)
  responses, and transient network failures, are retried with exponential
  backoff (respecting the API's `retry-after` header when present) instead of
  failing the whole slide on the first hiccup.
- **A single request per slide.** Each image gets exactly one Messages API
  call — no unnecessary round trips.

## Accessibility

The app itself is built to be usable with a screen reader and keyboard-only,
not just to produce accessible output:

- **Keyboard-operable upload.** The upload control is a real, natively
  focusable `<input type="file">` with an accessible name and description —
  not a decorative element with a synthetic click handler bolted on, and not
  a redundant second tab stop alongside one. Drag-and-drop is available as an
  additional, mouse-only convenience.
- **Live status announcements.** The overall batch status (`role="status"`)
  and any error (`role="alert"`) are in `aria-live` regions, so progress and
  problems are announced without the user needing to hunt for them. When a
  batch finishes with failures, the specific filenames are named — not just a
  count — so there's no need to manually scan the list to find out which
  slides need a retry.
- **Keyboard slide navigation.** <kbd>←</kbd>/<kbd>→</kbd> move between
  slides and <kbd>A</kbd> approves the selected one (ignored while focus is
  in a field or the settings dialog is open), so reviewing a batch doesn't
  require pointing at a rail row for every slide. Rail rows are real
  `<button>`s with `aria-current` marking the selected one, not `<div>`s with
  a synthetic click handler.
- **Per-slide regions.** Each result is `role="region"` with an accessible
  name from its filename, so navigating by landmark (a common screen-reader
  technique) gives clear "which slide is this" context — independent of
  whatever heading levels (`<h2>`/`<h3>`) the generated description itself
  uses internally.
- **Visible focus, semantic controls.** Keyboard focus always gets a
  visible ring (via `:focus-visible`, so mouse clicks don't paint stray
  outlines); settings use a native `<dialog>` (built-in focus trapping and Escape-to-
  close), grouped radio options use `<fieldset>`/`<legend>`, and the "HTML
  source" view is a native `<details>`/`<summary>` rather than a
  custom-built, keyboard-reimplemented
  toggle.

The **generated descriptions** are the other half of this: the prompt asks
for semantic headings, list grouping, MathML for every equation (with no
spoken reading added beside it: screen readers read the MathML),
an equation on a line of its own as `display="block"` and one in a
sentence inline (settled again on the way in by where the equation stands:
alone in its paragraph or not, whatever the model marked),
paragraph-based diagram descriptions (`<figure>`
is reserved for the slide image in the export, and any figure markup in a
description — model-written or hand-edited — is unwrapped to paragraphs on
the way out), real
`<table>` markup with `<th>` for data, a quotation the visual sets apart
(in quotation marks, in italics, or boxed) in a `<blockquote>`, with its
citation in a paragraph after it, not inside it (a screen reader would read
it as part of the quote), and the title of a work it names in `<cite>`, and color/emphasis described by what
it means rather than how it looks — see `app.js`'s `SYSTEM_PROMPT` for the
exact instructions. Rendering relies on the browser's native MathML support
(shipped in current Chrome, Firefox, and Safari).

## Hosting on GitHub Pages

1. Push this repository to GitHub.
2. In the repo, go to **Settings → Pages**.
3. Under **Build and deployment**, set **Source** to `Deploy from a branch`,
   pick the branch (e.g. `main`) and the `/ (root)` folder.
4. Save. GitHub will publish the site at
   `https://<your-username>.github.io/<repo-name>/`.

No secrets or environment variables are needed at deploy time — the API key
is entered by whoever uses the page, in their own browser.

## About the API endpoints

The app sends requests to `/v1/messages` exactly as the Anthropic SDK
would, using the key you enter during setup or in **Settings**. The key
itself picks the host — there is no user-configurable base URL:

- **MIT Parley** (`https://parley.api.mit.edu`), which proxies the
  Anthropic API. Keys are issued at
  [platform.parley.mit.edu/my-keys](https://platform.parley.mit.edu/my-keys).
- **Anthropic** (`https://api.anthropic.com`) for keys starting `sk-ant-`,
  from [console.anthropic.com](https://console.anthropic.com). These
  requests carry Anthropic's `anthropic-dangerous-direct-browser-access`
  opt-in header, which their API requires for direct browser calls.

## Security notes

- Your API key is only ever sent as an `x-api-key` header on requests to
  the API it belongs to (MIT Parley, or Anthropic for `sk-ant-` keys) — it
  is never sent anywhere else, and this site has no server component to
  intercept or log it.
- By default the key is kept only in page memory and is gone as soon as you
  reload or close the tab. The "remember" options use your browser's
  `sessionStorage`/`localStorage`, entirely client-side.
- This calls the API directly from a browser, which relies on the API host
  allowing cross-origin (CORS) requests from this page's origin — the host,
  not this app, controls whether that's permitted. Anthropic permits it via
  the browser-access header above; for Parley, If requests fail with a
  network error (not an HTTP error from the API), check your browser's
  DevTools console for a CORS message and, if you see one, ask MIT IT to
  allow browser access from this page's origin.
- Anyone who can read your page's network traffic (e.g. via browser
  devtools) can see your API key, the same as with any client-side API key
  usage — don't use a key with broader scope than you're comfortable
  exposing in your own browser.
- Model output is sanitized before being rendered — this matters because the
  description text is ultimately derived from an uploaded image, and text
  hidden in a slide (e.g. from a shared or third-party deck) could act as an
  indirect prompt injection attempting to steer the model into emitting
  unwanted markup. The sanitizer uses allowlists rather than blocklists
  where it matters most: `href`/`src` only accept `https:`, `mailto:`, or
  (for images) `data:image/` — anything else, including `javascript:` and
  `data:text/html`, is stripped; `style` and `target` attributes and event
  handler (`on*`) attributes are stripped outright; `<script>`, `<iframe>`,
  `<object>`, `<embed>`, `<style>`, `<form>`, `<meta>`, `<base>`, and `<link>`
  tags are removed everywhere, including inside SVG/MathML content (where a
  naive check can miss them — foreign-content elements keep their original
  tag-name casing instead of the uppercase HTML elements normally get).
  `<template>` and `<svg>` are removed too: a `<template>`'s content lives in
  a separate, detached DocumentFragment that a naive tree walk never
  descends into, and SVG's declarative animation elements (`<animate>`,
  `<set>`) can rewrite an attribute like `href` *after* it was already
  checked, once the sanitized fragment is live in the page — removing the
  whole subtree closes both without needing to enumerate every SVG
  sub-feature individually. An `<img>` that ends up with no valid `src` after
  that filtering is dropped entirely rather than left as a broken-image icon
  — the model has no legitimate URL to reference in the first place, so this
  only ever removes a hallucinated one. `contenteditable` is also stripped
  from every element: the description preview is directly editable in place,
  and a saved edit is re-run through this same sanitizer before it replaces
  the stored HTML, so that attribute can never leak into a saved description
  or the zip export.
- A `Content-Security-Policy` meta tag adds a second, independent layer on
  top of that sanitizer: no inline or external scripts, no inline styles, no
  `<object>`/`<embed>`, fonts restricted to this same origin (`font-src
  'self'` — the two fonts are self-hosted from `fonts/`, see Files below),
  and `connect-src` restricted to the two API endpoints — so even a
  sanitizer bug couldn't be used to run script or exfiltrate data to another
  host. The `.zip` and project-file exports are plain `<a download>` links
  to in-browser blobs — downloads aren't governed by `img-src`, so the CSP
  needs no allowance for them, and those exports never leave the browser.
- The learner PDF adds two allowances, both for this site's own files:
  `connect-src 'self'`, so the page can fetch the typesetter, fonts and
  speech rules from `vendor/`, and `'wasm-unsafe-eval'` in `script-src`, so
  the typesetter's WebAssembly can compile. The latter permits WebAssembly
  only — JavaScript string evaluation is still refused, which is why the
  vendored compiler glue is patched (see `vendor/README.md`). Neither adds a
  host data could be sent to.
- `media-src 'self' blob:` is the one place the policy admits a `blob:` URL,
  and it exists solely so **From video** can play a file you picked off your
  own disk. It grants no network origin, so it cannot be used to load remote
  media, and it is deliberately scoped to `media-src` alone — `default-src`
  and `img-src` still refuse `blob:`, which is why slide previews go on
  using `data:` URLs.

## Version number

The small badge next to the title is the version: the release in the
`VERSION` file, then the number of commits since it. The release commit for
2.0 reads `v2.0`, the commits after it `v2.0.1`, `v2.0.2` and on — so the badge
still says exactly which build is loaded, and it is generated by a git hook
rather than tracked by hand, so it can't drift out of sync with the history.
(Before 2.0 it was a plain build number, `v1` to `v77`.)

`.githooks/pre-commit` regenerates `version.js` (which just sets
`window.APP_VERSION`) from `VERSION` and `git rev-list --count HEAD`
immediately before every commit, and stages it into that same commit. For a
new release, change `VERSION` (say to `2.1`) and, in the same commit, set
`RELEASE_BASE` in the hook to `git rev-list --count HEAD` plus one. Git doesn't run hooks from
a repo automatically (that would let a cloned repo execute arbitrary code on
your machine), so after cloning, enable it once with:

```sh
git config core.hooksPath .githooks
```

Without that, `version.js` simply won't update on new commits, and the page
falls back to showing "dev".

Worth knowing what "won't update" looks like in practice, because it is quiet:
on an existing clone the badge does not read "dev", it keeps showing whatever
number was last committed while the app moves on without it. If the badge and
the commit count disagree, the hook is not enabled.

## Tests

`test/` holds browser regression suites — headless Chromium driving the real
app over a real HTTP origin, since ES modules, IndexedDB, downloads and the
CSP all behave differently over `file://`.

```sh
cd test
npm install && npx playwright install chromium   # once
node run.mjs                                     # every suite
node run.mjs regress8                            # just one
```

`run.mjs` starts its own static server on a port the OS picks, and exits
non-zero if anything fails. No API key is needed: every suite that exercises a
describe run intercepts the API call and answers it locally, and several assert
on the *number* of intercepted calls, so a suite that reached the network would
fail rather than quietly bill someone. `test/README.md` says what each suite
covers.

## Files

- `index.html` — page structure: onboarding screen, workspace, settings
  dialog, and the rail-row/detail-pane `<template>`s
- `style.css` — styling: the Living Isle design system (bold poster colors,
  thick ink outlines, flat "pop" shadows, playful display type); a single
  warm palette, no dark-mode scope
- `shared.js` — what the full app and the quick page both run: the prompts,
  the tunables, image preparation, the sanitiser and MathML checks, and the
  editor's list and quotation tools. Loaded before `app.js` or `quick.js`.
- `quick.html`, `quick.css`, `quick.js` — the quick page (below).
- `app.js` — settings, batch upload/queue handling, image optimization, cost
  estimation, the API calls (with retry/backoff), review/approve/revision
  state, zip export, sanitizing/rendering, and copy-to-clipboard
- `fonts/` — self-hosted Atkinson Hyperlegible (`AtkinsonHyperlegible-Regular.woff2`,
  `AtkinsonHyperlegible-Bold.woff2`, under the SIL Open Font License in
  `AtkinsonHyperlegible-OFL.txt`) for headings, buttons and status lines, and
  `Quicksand-Variable.woff2` for body text (see the note at the top of
  `style.css`), plus Open Sans (`OpenSans-Variable.woff2`,
  `OpenSans-Italic-Variable.woff2`, under the SIL Open Font License in
  `OpenSans-OFL.txt`), which only the description preview uses, so it reads
  as the description will in edX; without them the fallback font stack is
  used and nothing breaks
- `learner-pdf.mjs` — the learner PDF: HTML and MathML to Typst, spoken
  alt text for equations, compiling, and the PDF/UA-1 identification;
  loaded on demand
- `vendor/` — the Typst compiler, fonts and Speech Rule Engine the learner
  PDF uses, with their licences and a note on the one local patch (see
  `vendor/README.md`)
- `preview-only.html` — a CSP-stripped copy of `index.html` used only for
  taking design screenshots; not part of the deployed app
- `version.js` — generated by `.githooks/pre-commit`; not hand-edited
- `.githooks/pre-commit` — regenerates `version.js` on every commit
- `VERSION` — the current release, `2.0`; the hook reads it
- `test/` — browser regression suites and the runner that serves the app to
  them; the only place in the repo npm is involved
