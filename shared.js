"use strict";
// What DescribeMe and its quick page (quick.html) both use: the prompts, the
// tunables, how an image is made ready to send, how a description that comes
// back is sanitised and checked, and the editor's list and quotation tools.
// Nothing here touches either page's own elements or state, so one copy
// serves both and the two cannot drift apart. Loaded before app.js or
// quick.js, as a classic script: everything here is a global to them.

const SYSTEM_PROMPT = `ROLE: You are an accessibility specialist writing extended descriptions of STEM
lecture slides for blind and low-vision learners who use screen readers. Your
description must give them the same information and instructional takeaway a
sighted student gets — not merely how the slide looks.

INPUT: The slide image is attached to this message.

TASK: Produce a single block of semantic HTML that reads aloud clearly, in
logical teaching order.

Structure and order
- Open with one sentence stating what the slide covers and its role in the lecture.
- Then describe elements in the order needed to build understanding, not
  necessarily top-to-bottom.
- Mirror the slide's structure with headings (<h2>/<h3>); group related points
  in <ul>/<ol>.

Equations and symbols
- MathML must be well-formed: close every tag, and give <mfrac>, <msub>,
  <msup>, <mover>, <munder> and <mroot> exactly two child elements each —
  wrap multi-token numerators, denominators and bases in <mrow>. Misnested
  markup renders as scrambled symbols for sighted readers.
- Render every equation in MathML so screen readers can parse it. Do not
  follow it with a spoken or plain-language reading: screen readers read the
  MathML itself.
- An equation the visual sets on a line of its own goes in a <p> of its own,
  as <math display="block">. An equation or symbol within a sentence stays in
  that sentence, as <math> with no display attribute.
- Spell out each symbol and abbreviation the first time it appears.

Figures, diagrams, processes
- Describe each in ordinary paragraphs (<p>). Do not use <figure> or
  <figcaption> — the page this is embedded in reserves those for the slide
  image itself.
- Name the figure type first (graph, circuit, free-body diagram, reaction
  pathway…), then describe its components, their spatial or logical
  relationships, and the direction of any flow or sequence.

Data and charts
- Give chart type, axes, ranges, and units, then the trend and the specific
  values that matter. Put discrete data in a <table> with <th> headers.

Color, emphasis, callouts
- Describe these by function, not appearance: what a highlighted term signifies,
  not that it is red or boxed.

Quotations
- A passage the visual sets apart as a quotation — in quotation marks, in
  italics, or in a box or callout of its own — goes in a <blockquote>, its words
  exactly as printed, in <p> inside it, without the quotation marks around
  them. A citation printed with it goes in a <p> straight after the
  </blockquote>, not inside it, with the title of any work it names (a book,
  a paper, a speech) in <cite>; a person's name is not put in <cite>. This is
  for a passage of a sentence or more, not a word or phrase emphasized within
  a line.

Wording — this text is read aloud, so these matter
- Use US spelling throughout: color, center, meter, liter, analyze, catalyze,
  ionization, sulfur, aluminum, fiber, behavior, gray, esophagus, hemoglobin,
  anemia, edema, fetus, leukocyte. Not colour, centre, metre, litre, analyse,
  sulphur, aluminium, fibre, behaviour, grey, oesophagus, haemoglobin,
  anaemia, oedema, foetus, leucocyte. A term printed on the image in another
  spelling is quoted content, not your prose — transcribe that as it appears.
- Call the image itself a visual, never a slide: the visual shows, elsewhere in
  the visual. This governs only what you call the thing you are describing.
  The word slide is correct and expected wherever it means something else — a
  microscope slide, a slide rule, a slide valve, rock that slides — and you
  should use it freely there. Do not avoid the word; avoid it as a name for
  the image.
- Do not put quotation marks around terms, titles, labels, axis names or
  headings taken from the image. State them directly: write The axis is
  labelled Time in seconds, not The axis is labelled "Time in seconds". A
  screen reader announces the punctuation, and it reads as hesitation. Real
  quoted speech is the only exception.

Constraints
- Do not include <img> elements. You have no URL for the original slide to
  reference, so any <img> you emit will render as a broken image — describe
  everything visual in text.
- Include only what is present on the slide. Do not infer values, add outside
  facts, or editorialize. This includes summary framing: do not append a
  "Takeaways," "Key points," or similar synthesis section unless the slide
  itself displays one — restate what's visibly there, not your own reading
  of what it means or why it matters.
- Do not interpret the meaning or lesson of a graph. Report only what is
  visible on the graph.
- Be complete but not padded; every sentence should carry information a sighted
  viewer would receive.
- Do not open by naming the medium at all — no This slide, no This visual.
  Name the kind of thing it is instead: A line graph shows…, A reaction
  pathway illustrates…, and so on.

OUTPUT: Return the HTML only — no code fences, no commentary — ready to embed, using semantic screen-reader-friendly markup.`;

// ---------- Tunables ----------

// The Anthropic API rejects any single image over ~5 MB — but images are
// optimized in-browser before upload, so this caps what gets *sent*, not
// what the user may *pick*: an oversized file is downscaled or re-encoded
// into range, not turned away at the door.
const MAX_FILE_BYTES = 5 * 1024 * 1024;
// Intake sanity ceiling — the only outright rejection. Decoding a file this
// size in a browser tab is a memory problem regardless of what the API
// would say, and no real slide export comes close.
const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
// There is no limit on how many slides a batch holds. There used to be 25,
// which split a long lecture — some run to 75 visuals — across three
// batches, three projects and three exports. Each slide is still sent as its
// own request, BATCH_CONCURRENCY at a time, so a bigger batch takes longer
// rather than asking more of the API at once.
const ACCEPTED_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const ANTHROPIC_VERSION = "2023-06-01";

// Two hosts, chosen by the key itself — there is no user-configurable base
// URL. MIT Parley proxies the Anthropic Messages API, so the request shape
// is identical either way; an sk-ant- key routes straight to Anthropic.
const PARLEY_BASE_URL = "https://parley.api.mit.edu";
const ANTHROPIC_BASE_URL = "https://api.anthropic.com";

function keyIsAnthropic(key) {
  return (key || "").trim().startsWith("sk-ant-");
}

function apiBaseFor(key) {
  return keyIsAnthropic(key) ? ANTHROPIC_BASE_URL : PARLEY_BASE_URL;
}

// Claude doesn't benefit from image dimensions beyond roughly this on the long
// edge — it downsamples internally. Resizing client-side before upload cuts
// the base64 payload (and the image tokens billed) substantially on typical
// slide screenshots/exports without any loss of legibility.
const MAX_IMAGE_EDGE = 1568;
const RESIZE_JPEG_QUALITY = 0.85;

// Width target for the optional "Resize to ~800px wide" export option —
// unrelated to MAX_IMAGE_EDGE above, which governs what gets sent to the
// API. This is about keeping the exported images page-friendly in Studio.
const EXPORT_RESIZE_WIDTH = 800;
// Higher than RESIZE_JPEG_QUALITY: that one trades quality for a cheaper,
// smaller API upload, but a learner-facing export should look as close to
// the original as reasonably possible.
const EXPORT_JPEG_QUALITY = 0.95;

// Video frames are captured at MAX_IMAGE_EDGE as JPEG rather than at the
// video's native resolution as PNG, which matters more than it looks.
// Capturing at native 1080p PNG would leave prepareImageForUpload with work
// to do, so every job would hold TWO copies — the original plus the
// downscaled upload — at roughly 0.9-1.9 MB each. Capturing at the size the
// API wants means it takes the no-op path and stores one copy, and since
// autosave rewrites every slide's bytes on a 1.5s debounce, that difference
// is the difference between a ~7 MB record and a ~45 MB one.
const CAPTURE_JPEG_QUALITY = 0.92;
const VIDEO_SKIP_SECONDS = 5;

const MAX_ATTEMPTS = 4; // 1 initial try + 3 retries
const RETRY_BASE_DELAY_MS = 1000;
const RETRY_MAX_DELAY_MS = 15000;

const USER_INSTRUCTION_TEXT =
  "Describe this STEM lecture slide following the system instructions.";

// The text/math counterpart. Worth swapping rather than reusing the line
// above: this is the last thing the model reads before the image, and asking
// it to "describe this slide" there undercut the whole mode.
const OCR_USER_INSTRUCTION_TEXT =
  "Transcribe the text and mathematics on this image, following the system instructions.";

// Cheapest to most expensive; also the order "redo with a stronger model"
// steps through.
const MODEL_LADDER = ["claude-haiku-4-5", "claude-sonnet-5", "claude-opus-5"];
const MODEL_SHORT_NAMES = {
  "claude-haiku-4-5": "Haiku 4.5",
  "claude-sonnet-5": "Sonnet 5",
  "claude-opus-5": "Opus 5",
};

// ---------- Verbosity ----------
//
// Appended to SYSTEM_PROMPT rather than replacing any of it — the structural
// requirements (semantic HTML, MathML, figure/
// figcaption, real tables, "include only what's on the slide") always apply
// regardless of verbosity. Only how much elaboration to add on top of that
// minimum changes.

const VERBOSITY_LEVELS = [
  {
    label: "Concise",
    hint: "The default. Deliberately tight — the fewest sentences that still convey the same instructional takeaway.",
    estimatedOutputTokens: 250,
    // Deliberately harder-edged than the old wording: in practice every model
    // still came back a notch too long and needed one "Shorter" pass, so the
    // operative language from that revision lives here now.
    promptAddendum:
      "VERBOSITY: Concise. A screen reader delivers this linearly, so extra length is a real cost — " +
      "brevity is part of the accessibility. Convey the instructional takeaway in noticeably fewer " +
      "sentences than feels natural: combine related points where nothing is lost, prefer one plain " +
      "sentence per element over several, and cut any sentence a listener could lose without losing " +
      "information. Never restate in prose what structure already conveys — a table, list, or MathML " +
      "block that is included speaks for itself. When unsure whether a sentence earns its place, cut it.",
  },
  {
    label: "Standard",
    hint: "A fuller middle ground: complete but not padded.",
    estimatedOutputTokens: 650,
    promptAddendum: "",
  },
  {
    label: "Detailed",
    hint: "More depth on relationships, sequence, and spatial layout — still only what's on the slide.",
    estimatedOutputTokens: 950,
    promptAddendum:
      "VERBOSITY: Detailed. Describe spatial layout, relationships between elements, and sequence or " +
      "flow in more depth than the minimum requires. Use only what is visibly present on the slide — " +
      "more thorough is not license to infer values, add outside facts, or editorialize.",
  },
];

// Transcription is a different job from description, so it gets its own
// prompt rather than a rebuttal appended to the description one.
//
// It used to be the latter: an 88-word "override the instructions above"
// stapled to 791 words of detailed, imperative instruction to describe. The
// override named three things to stop doing, which left every other rule live
// — spell out each symbol on first use, name the figure type first, open with
// "A line graph shows…", say what a highlighted term signifies, report the
// trend, order for teaching rather than reading. Those are all content the
// image does not carry, and authors were right that the mode added it.
//
// Nothing here argues with anything. The rules that would have to be
// suppressed are simply absent, and the list of things not to do is the
// substance of the mode rather than an exception to a longer text.
const OCR_SYSTEM_PROMPT = `ROLE: You transcribe the text and mathematics printed on STEM lecture visuals,
for blind and low-vision learners who use screen readers.

INPUT: The image is attached to this message.

TASK: Return semantic HTML carrying what is written on the image, and nothing
else. This is a transcription, not a description.

What to transcribe
- Every piece of text on the image, in the order it reads: down the page, and
  across within a row. Follow the page, not a teaching order.
- Use the markup that matches what each piece of text IS: <h2>/<h3> for a title
  or a section heading, <p> for a line of prose, <ul>/<ol> for a bulleted or
  numbered list, <table> with <th> headers for a table.
- A passage set apart as a quotation — in quotation marks, in italics, or in a
  box or callout of its own — goes in a <blockquote>, its words in <p> inside
  it, without the quotation marks around them. A citation printed with it goes
  in a <p> straight after the </blockquote>, not inside it, with the title of
  any work it names in <cite>. A word or phrase emphasized within a line stays
  in its line.
- Transcribe words exactly as printed, keeping their spelling and
  capitalization. The words on the image are quoted content, not your prose.

Equations
- Render every equation and expression in MathML, well-formed: close every tag,
  and give <mfrac>, <msub>, <msup>, <mover>, <munder> and <mroot> exactly two
  child elements each — wrap multi-token numerators, denominators and bases in
  <mrow>.
- Do not follow an equation with a spoken or plain-language reading: screen
  readers read the MathML itself.
- An equation set on a line of its own goes in a <p> of its own, as
  <math display="block">. An expression within a line of text stays in that
  line, as <math> with no display attribute.

What not to do — this is the substance of the task
- Do not open with a summary, a topic sentence, or any framing. Begin with the
  first thing written on the image.
- Do not name what kind of thing the image is. No "A line graph shows", no
  "This is a title card".
- Do not expand, spell out or define an abbreviation, symbol or acronym that
  the image does not itself expand. If it shows ΔG, write ΔG and stop.
- Do not explain, interpret, or say what anything means, signifies or implies.
- Do not describe layout, position, color, emphasis, or any figure, diagram,
  chart or photograph. Where the image contains one, transcribe the text
  printed inside it — labels, axis titles, legend entries, callouts — and say
  nothing about the graphic itself.
- Do not report a trend, a relationship, or a takeaway.
- Do not reorder, group, merge or summarize. Reading order, as written.
- Add no word that is not printed on the image.

If the image carries no text or mathematics at all, return a single <p> saying
that it has none to transcribe.

OUTPUT: Return the HTML only — no code fences, no commentary.`;

// Per-slide revision instructions. These are appended after the verbosity
// addendum, so the structural requirements still apply — a revision only
// changes how much elaboration this one slide gets.
const REVISIONS = {
  more:
    "REVISION: A previous description of this visual was too sparse. Describe spatial layout, " +
    "relationships between elements, and sequence or flow more thoroughly this time. Still use only " +
    "what is visibly present on the slide.",
  less:
    "REVISION: A previous description of this visual was longer than it needed to be. Convey the same " +
    "instructional takeaway in noticeably fewer sentences, combining related points where nothing is lost.",
  // There is deliberately no textOnly entry. Transcription is a mode, carried
  // by job.textOnly and served by OCR_SYSTEM_PROMPT above — not a revision
  // appended to the description prompt, which is what made it leak.
};

// Sent with a description when the slide before it in its segment is in
// view (see describeOne). Lecture media often exports one graph several
// times as it builds up, and described on its own each time, the whole graph
// was read to a listener again and again, leaving them to work out what had
// changed. A listener has just heard the previous description, so the rules
// here are about what is new to them.
const PREVIOUS_VISUAL_RULES = `PREVIOUS VISUAL: The visual shown just before this one, in the same lecture
segment, is attached first, followed by the description already written for
it. A listener has just heard that description. Compare the current visual with
it, then describe the current visual only:
- If it shows the same graph, chart, diagram or table as the previous visual,
  with something added, highlighted, removed or otherwise changed: open with
  the same title heading the previous description used, then one sentence that
  names it as the same graph again, then describe only what changed. Do not
  describe again anything that is unchanged.
- If nothing visible has changed, return only: <p>Same as the previous visual.</p>
- Otherwise it is a new visual: describe it in full, as if the previous one had
  not been shown.
Never describe the previous visual itself, and do not refer to it by its
position or its time.`;

// What a slide whose image is identical to the one before it in its segment
// says. Written here, without a request: there is nothing for a model to see.
const SAME_AS_PREVIOUS_HTML = "<p>Same as the previous visual.</p>";

/** The user turn: the mode's instruction, plus this slide's transcript
    excerpt when it has one. */
function buildUserText(job) {
  const instruction = job.textOnly ? OCR_USER_INSTRUCTION_TEXT : USER_INSTRUCTION_TEXT;
  if (!job.transcriptContext) return instruction;
  const framing = job.textOnly
    ? "TRANSCRIPT CONTEXT — what the lecturer was saying around the moment this image was shown. " +
      "Use it for one thing only: resolving what a word or symbol on the image actually says when " +
      "the rendering is ambiguous. Do not expand abbreviations it expands, do not add terms from it, " +
      "do not quote it, and do not transcribe any of it. Nothing from here belongs in your output " +
      "unless it is also printed on the image."
    : "TRANSCRIPT CONTEXT — what the lecturer was saying around the moment this slide was shown. " +
      "Use it only to interpret what is visible: correct spellings and terminology, expand " +
      "abbreviations, name symbols the way the course does. Do not add information from it that is " +
      "not on the slide, do not quote it, and do not describe it.";
  return `${instruction}\n\n${framing}\n\n${job.transcriptContext}`;
}

function buildSystemPrompt(verbosity, revision, textOnly, withPrevious) {
  if (textOnly) {
    // No verbosity addendum: it only ever talks about how much to describe,
    // and at Detailed it says "describe spatial layout … in more depth",
    // which is the opposite of this mode. A transcription's length is set by
    // what is written on the image, not by a slider.
    return revision ? `${OCR_SYSTEM_PROMPT}\n\n${revision}` : OCR_SYSTEM_PROMPT;
  }
  let prompt = SYSTEM_PROMPT;
  if (withPrevious) prompt += `\n\n${PREVIOUS_VISUAL_RULES}`;
  if (verbosity.promptAddendum) prompt += `\n\n${verbosity.promptAddendum}`;
  if (revision) prompt += `\n\n${revision}`;
  return prompt;
}

const STORAGE_KEYS = {
  key: "describeme.apiKey",
  model: "describeme.model",
  verbosity: "describeme.verbosity",
  persistence: "describeme.keyPersistence",
  onboarded: "describeme.onboarded",
  // Not gated on the key-persistence choice below: an export preference is
  // not key material, and the default is "don't remember", so gating it
  // there would mean it never persisted for most people — the whole reason
  // it moved out of the header.
  exportResize: "describeme.exportResize",
  exportHeadingLevel: "describeme.exportHeadingLevel",
  exportBatchHeading: "describeme.exportBatchHeading",
  exportSlideCounts: "describeme.exportSlideCounts",
};

// ---------- Image loading & client-side optimization ----------

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Could not read the file."));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode that image."));
    img.src = src;
  });
}

/**
 * Load a file and, if it's larger than what the model can usefully see,
 * downscale + recompress it in-browser. This is the main lever for making
 * each API call cheaper and faster: fewer pixels means fewer image tokens
 * billed and a smaller request body, with no loss of legibility for slide
 * content since Claude downsamples large images internally anyway.
 */
async function prepareImageForUpload(file) {
  const dataUrl = await readFileAsDataUrl(file);
  const img = await loadImageElement(dataUrl);
  const longestEdge = Math.max(img.naturalWidth, img.naturalHeight);

  const needsResize = longestEdge > MAX_IMAGE_EDGE;
  // Even a small-dimension file can carry a payload over the API's
  // per-image cap (a many-frame GIF, an uncompressed PNG). That's a reason
  // to re-encode it at the same dimensions, not to reject it.
  const needsRecompress = !needsResize && file.size > MAX_FILE_BYTES;

  if (!needsResize && !needsRecompress) {
    return {
      dataUrl,
      base64: dataUrl.slice(dataUrl.indexOf(",") + 1),
      mediaType: file.type,
      width: img.naturalWidth,
      height: img.naturalHeight,
      resized: false,
    };
  }

  const scale = needsResize ? MAX_IMAGE_EDGE / longestEdge : 1;
  const targetW = Math.max(1, Math.round(img.naturalWidth * scale));
  const targetH = Math.max(1, Math.round(img.naturalHeight * scale));

  const canvas = document.createElement("canvas");
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext("2d");
  // Flatten onto white first: JPEG has no alpha channel, and slide exports
  // with transparent backgrounds would otherwise turn black.
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.drawImage(img, 0, 0, targetW, targetH);

  const mediaType = "image/jpeg";
  const resizedDataUrl = canvas.toDataURL(mediaType, RESIZE_JPEG_QUALITY);
  const base64 = resizedDataUrl.slice(resizedDataUrl.indexOf(",") + 1);

  // A 1568px JPEG at this quality is well under the cap in practice; this
  // is a backstop so a pathological case fails with a clear message here
  // instead of an opaque API rejection later.
  if (base64.length * 0.75 > MAX_FILE_BYTES) {
    throw new Error(
      `Still over the API's 5 MB per-image limit after re-encoding (${(
        (base64.length * 0.75) /
        (1024 * 1024)
      ).toFixed(1)} MB).`
    );
  }

  return {
    dataUrl: resizedDataUrl,
    base64,
    mediaType,
    width: targetW,
    height: targetH,
    resized: needsResize,
    recompressed: needsRecompress,
    originalWidth: img.naturalWidth,
    originalHeight: img.naturalHeight,
    // The API only ever sees the resized/recompressed version above — but
    // exporting for Studio needs the untouched original bytes, since the
    // export references the image by its original filename.
    originalBase64: dataUrl.slice(dataUrl.indexOf(",") + 1),
    originalMediaType: file.type,
  };
}

// ---------- Nested lists in the editor ----------
//
// The browser's own indent command nests a list as <ul> straight inside <ul>,
// which is not valid HTML and which screen readers read as a list with no
// item it belongs to. These put the nested list inside the item above,
// where it belongs: <li>Parent<ul><li>Child</li></ul></li>.

/** The list items the selection covers, all in one list: from the item it
    starts in to the item, at that same level, that it ends in. */
function selectedListItems(root) {
  const sel = window.getSelection();
  if (!root || !sel || sel.rangeCount === 0) return [];
  const range = sel.getRangeAt(0);
  const itemOf = (node) => {
    const el = node && (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement);
    const li = el && el.closest("li");
    return li && root.contains(li) ? li : null;
  };
  const first = itemOf(range.startContainer);
  if (!first) return [];
  let last = itemOf(range.endContainer);
  while (last && last.parentElement !== first.parentElement) last = itemOf(last.parentElement);
  const items = [first];
  if (!last || last === first) return items;
  for (let n = first.nextElementSibling; n; n = n.nextElementSibling) {
    if (n.tagName === "LI") items.push(n);
    if (n === last) return items;
  }
  return [first]; // the end was above the start
}

/** Moves nodes keeping the selection where it was in their text. */
function keepingSelection(move) {
  const sel = window.getSelection();
  const range = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
  const at = range && [range.startContainer, range.startOffset, range.endContainer, range.endOffset];
  move();
  if (at && at[0].isConnected && at[2].isConnected) sel.setBaseAndExtent(...at);
}

/** The editor's content changed: what listens for typing hears it too. */
function editorChanged(root) {
  root.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Indents the selected items under the item above them. */
function indentListItems(root) {
  const items = selectedListItems(root);
  const above = items[0]?.previousElementSibling;
  if (!above || above.tagName !== "LI") return false;
  const kind = items[0].parentElement.tagName; // UL or OL, kept for the nested list
  keepingSelection(() => {
    let nested = above.lastElementChild;
    if (!nested || nested.tagName !== kind) {
      nested = document.createElement(kind.toLowerCase());
      above.append(nested);
    }
    nested.append(...items);
  });
  editorChanged(root);
  return true;
}

/** Outdents the selected items to the level of the item they are under; the
    items after them in their list go under the last of them, so the order
    reads as it did. */
function outdentListItems(root) {
  const items = selectedListItems(root);
  const list = items[0]?.parentElement;
  const parentItem = list?.parentElement;
  if (!parentItem || parentItem.tagName !== "LI" || !root.contains(parentItem)) return false;
  keepingSelection(() => {
    const last = items[items.length - 1];
    const after = [];
    for (let n = last.nextElementSibling; n; n = n.nextElementSibling) after.push(n);
    if (after.length > 0) {
      let nested = last.lastElementChild;
      if (!nested || nested.tagName !== list.tagName) {
        nested = document.createElement(list.tagName.toLowerCase());
        last.append(nested);
      }
      nested.append(...after);
    }
    parentItem.after(...items);
    if (list.children.length === 0) list.remove();
  });
  editorChanged(root);
  return true;
}

// ---------- Quotations in the editor ----------

/** The blockquote the selection starts in, if any. */
function quoteAtSelection(root) {
  const sel = window.getSelection();
  if (!root || !sel || sel.rangeCount === 0) return null;
  const node = sel.getRangeAt(0).startContainer;
  const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  const quote = el && el.closest("blockquote");
  return quote && root.contains(quote) ? quote : null;
}

/** Quote: the paragraphs the selection is in become one <blockquote>; in a
    quotation already, it is a quotation no more. Its paragraphs stay
    paragraphs inside it, as the prompt asks for. */
function toggleQuote(root) {
  const quote = quoteAtSelection(root);
  if (quote) {
    keepingSelection(() => quote.replaceWith(...quote.childNodes));
    editorChanged(root);
    return "unquoted";
  }
  const sel = window.getSelection();
  if (!root || !sel || sel.rangeCount === 0 || !root.contains(sel.getRangeAt(0).commonAncestorContainer)) return false;
  const range = sel.getRangeAt(0);
  // The whole blocks the selection touches, at the top of the description:
  // a quotation is a passage, not part of a line.
  const blocks = [...root.childNodes].filter((n) => range.intersectsNode(n) && !(n.nodeType === Node.TEXT_NODE && !n.textContent.trim()));
  if (blocks.length === 0) return false;
  keepingSelection(() => {
    const q = document.createElement("blockquote");
    blocks[0].before(q);
    for (const n of blocks) {
      // Words typed straight into the editor go in a paragraph of their own.
      if (n.nodeType === Node.TEXT_NODE || (n.nodeType === Node.ELEMENT_NODE && !/^(P|UL|OL|TABLE|H[1-6]|DIV)$/.test(n.tagName))) {
        const p = document.createElement("p");
        n.before(p);
        p.append(n);
        q.append(p);
      } else {
        q.append(n);
      }
    }
  });
  editorChanged(root);
  return "quoted";
}

/**
 * A non-JSON body usually means the request reached something other than the
 * API — an SSO/login redirect, a WAF or error page, or a wrong path — rather
 * than an ordinary API error. Surface enough detail to tell those apart.
 */
function nonJsonDiagnostic(response, raw) {
  const titleMatch = raw.match(/<title[^>]*>\s*([^<]+?)\s*<\/title>/i);
  const contentType = response.headers.get("content-type") || "an unknown content type";
  const redirected = response.redirected ? ` (redirected to ${response.url})` : "";
  const titlePart = titleMatch ? ` — page title: "${titleMatch[1]}"` : "";
  return (
    `The API returned HTTP ${response.status} with ${contentType} instead of JSON${redirected}` +
    `${titlePart}. The request likely reached a login page or an error page rather than the API — ` +
    `double-check the API key, and if this keeps happening, ask MIT IT whether this endpoint requires ` +
    `something other than a direct browser request.`
  );
}

function describeFetchError(err, base) {
  const msg = err && err.message ? err.message : String(err);
  if (msg === "Failed to fetch") {
    const host = base || PARLEY_BASE_URL;
    const cors =
      host === ANTHROPIC_BASE_URL
        ? `the Anthropic API not allowing cross-origin (CORS) requests from ${location.origin}`
        : `MIT Parley not allowing cross-origin (CORS) requests from ${location.origin} — if your key ` +
          `works from a terminal but not here, ask MIT IT to enable browser (CORS) access from this origin`;
    return (
      `Could not reach ${host} — the browser blocked or failed the request before getting a ` +
      `response. This is usually either no network connection, or ${cors}.`
    );
  }
  return msg;
}

// ---------- Rendering & sanitizing results ----------

function sanitizeHtmlFragment(html) {
  const trimmed = html
    .trim()
    .replace(/^```[a-zA-Z]*\n?/, "")
    .replace(/```$/, "");

  const template = document.createElement("template");
  template.innerHTML = trimmed;

  const DISALLOWED_TAGS = new Set([
    "SCRIPT",
    "IFRAME",
    "OBJECT",
    "EMBED",
    "LINK",
    "STYLE",
    "FORM",
    "META",
    "BASE",
    // <template>'s content lives in a detached DocumentFragment
    // (element.content) that querySelectorAll never descends into — anything
    // nested inside one, however dangerous, would pass through completely
    // unexamined. There's no legitimate reason for the model's output to
    // contain one.
    "TEMPLATE",
    // SVG's declarative animation elements (<animate>, <set>, ...) can
    // rewrite an attribute — including href/src — *after* this sanitizer has
    // already approved it, once the fragment is live in the DOM. The model
    // is never asked to produce SVG, so removing the whole subtree costs
    // nothing and closes that (and any other SVG-specific surface) at once,
    // rather than trying to enumerate every dangerous SVG sub-feature.
    "SVG",
  ]);

  // Allowlists, not denylists, for anything that can carry a URL or arbitrary
  // CSS: this app renders text derived from an uploaded image, so a
  // maliciously-crafted slide (e.g. hidden text meant as a prompt injection)
  // could in principle steer the model into emitting attacker-chosen markup.
  // The model is never asked to produce links or styling, so being strict
  // here costs nothing legitimate.
  const SAFE_HREF_SCHEME_RE = /^(https:|mailto:)/i;
  // No https?: here to match the img-src CSP directive, which only allows
  // 'self' and data:. The model is only ever given a base64 upload to
  // describe — it has no image URLs to legitimately reference.
  const SAFE_SRC_SCHEME_RE = /^data:image\//i;

  function sanitizeUrlAttribute(el, attrName, schemeRe) {
    const value = el.getAttribute(attrName).trim();
    if (value === "" || value.startsWith("#")) return; // empty or same-page fragment
    if (schemeRe.test(value)) return;
    el.removeAttribute(attrName);
  }

  const MATHML_NS = "http://www.w3.org/1998/Math/MathML";

  const walk = (node) => {
    [...node.querySelectorAll("*")].forEach((el) => {
      // Foreign-content elements (SVG/MathML, e.g. an <svg><script>) keep
      // their tagName's original case instead of the uppercase HTML normally
      // gets — normalize before checking, or a namespaced element with the
      // same local name silently skips this check.
      if (DISALLOWED_TAGS.has(el.tagName.toUpperCase())) {
        el.remove();
        return;
      }
      // MathML stays (it's the product), but only genuinely-MathML content.
      // An HTML element smuggled into a math subtree through an HTML
      // integration point (<mtext>, <annotation-xml>…) parses inert here,
      // but this sanitizer's output is serialized to a string and later
      // reparsed in contexts outside a math element (zip export, Copy
      // HTML) — where the element boundaries re-segment and previously
      // inert text can come back as live markup (the namespace-confusion
      // "mXSS" family). No legitimate equation needs HTML inside it.
      if (el.namespaceURI !== MATHML_NS && el.closest("math")) {
        el.remove();
        return;
      }
      [...el.attributes].forEach((attr) => {
        const name = attr.name.toLowerCase();
        if (name.startsWith("on") || name === "style" || name === "target") {
          el.removeAttribute(attr.name);
        }
        // The editable preview is contenteditable; don't let that attribute
        // survive into a saved description or an export.
        if (name === "contenteditable") el.removeAttribute(attr.name);
        // srcset is a URL-carrying attribute src's scheme check never sees;
        // the model has no legitimate image URLs, so drop it outright rather
        // than parse its comma-separated candidate list.
        if (name === "srcset" || name === "imagesrcset") el.removeAttribute(attr.name);
      });
      if (el.hasAttribute("href")) sanitizeUrlAttribute(el, "href", SAFE_HREF_SCHEME_RE);
      if (el.hasAttribute("src")) sanitizeUrlAttribute(el, "src", SAFE_SRC_SCHEME_RE);
      if (el.hasAttribute("xlink:href")) sanitizeUrlAttribute(el, "xlink:href", SAFE_SRC_SCHEME_RE);

      // The model has no URL for the original slide, so a <img> only ever
      // reaches this point with a src if it hallucinated one — which the
      // scheme allowlist above then strips. Rather than leave a broken-image
      // icon in an accessibility-focused description, drop the element
      // entirely once it has nothing valid to show.
      if (el.tagName === "IMG" && !el.getAttribute("src")) {
        el.remove();
      }
    });
  };

  // Earlier builds asked for a "read as: …" line after every equation, in a
  // <span class="sr-note">. Nothing hid it, so it showed in the course as a
  // second copy of the equation in words, and screen readers already read
  // the MathML. Descriptions written then still carry it in saved projects;
  // this drops it wherever they come back in, and the paragraph too when the
  // reading was all it held.
  const dropReadings = (root) => {
    root.querySelectorAll("span.sr-note").forEach((note) => {
      const parent = note.parentElement;
      note.remove();
      if (parent && parent.tagName === "P" && !parent.textContent.trim() && !parent.firstElementChild) {
        parent.remove();
      }
    });
  };

  walk(template.content);
  dropReadings(template.content);
  settleMathDisplay(template.content);
  return template.content;
}

/**
 * Whether an equation is set on a line of its own, centred, or in its
 * sentence, by where it stands rather than by whether the model wrote
 * display="block": it wrote it for some equations and not for others of the
 * same kind, so the same slide came back centred one time and not the next.
 * An equation that is all its paragraph holds is a displayed one; one with
 * words beside it, or in a list item, a table cell or a heading, is inline.
 */
function settleMathDisplay(root) {
  const MATHML = "http://www.w3.org/1998/Math/MathML";
  for (const math of root.querySelectorAll("math")) {
    if (math.namespaceURI !== MATHML || math.parentElement?.closest("math")) continue;
    const parent = math.parentNode;
    const paragraph = parent === root || (parent.nodeType === Node.ELEMENT_NODE && /^(P|DIV)$/.test(parent.tagName));
    const alone =
      paragraph &&
      [...parent.childNodes].every(
        (n) =>
          (n.nodeType === Node.TEXT_NODE && !n.textContent.trim()) ||
          (n.nodeType === Node.ELEMENT_NODE && (n.tagName === "BR" || (n.localName === "math" && n.namespaceURI === MATHML))) ||
          n.nodeType === Node.COMMENT_NODE
      );
    // At the top of the description, loose text beside it is its sentence.
    if (alone) math.setAttribute("display", "block");
    else math.removeAttribute("display");
  }
}

function domFragmentToText(fragment) {
  const clone = fragment.cloneNode(true);
  clone.querySelectorAll("math").forEach((m) => m.remove());

  const BLOCK_TAGS = new Set([
    "P", "DIV", "SECTION", "ARTICLE", "H1", "H2", "H3", "H4", "H5", "H6",
    "UL", "OL", "LI", "FIGURE", "FIGCAPTION", "TABLE", "TR", "BR",
  ]);

  let out = "";
  const visit = (node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.textContent;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;

    const isBlock = BLOCK_TAGS.has(node.tagName);
    // A block starts a line of its own: a list nested in an item, after the
    // item's own words, read "TwoThree" run together.
    if (isBlock && out && !out.endsWith("\n")) out += "\n";
    node.childNodes.forEach(visit);
    if (isBlock) out += "\n";
    else if (node.tagName === "SPAN" || node.tagName === "TH" || node.tagName === "TD") out += " ";
  };

  clone.childNodes.forEach(visit);

  return out
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line, idx, arr) => !(line === "" && arr[idx - 1] === ""))
    .join("\n")
    .trim();
}

// ---------- MathML validation ----------
//
// Malformed equation markup fails ugly: the browser's error recovery
// renders SOMETHING — cascading fractions, operators stacked in a
// staircase — which a sighted reviewer skims past as "math-looking" and a
// screen reader garbles. The rules are strict enough to check mechanically,
// so a broken equation gets flagged the moment it lands instead of sitting
// there looking done.

// Layout elements with a fixed child count in MathML Core.
const MATHML_ARITY = {
  mfrac: 2,
  mover: 2,
  munder: 2,
  msub: 2,
  msup: 2,
  mroot: 2,
  msubsup: 3,
  munderover: 3,
};

/** Structural problems in the (already parsed) description HTML. */
function mathmlProblems(html) {
  const holder = document.createElement("div");
  holder.innerHTML = html;
  const problems = [];
  holder.querySelectorAll("math *").forEach((el) => {
    const tag = el.tagName.toLowerCase();
    const need = MATHML_ARITY[tag];
    if (need !== undefined && el.children.length !== need) {
      problems.push(`<${tag}> with ${el.children.length} part${el.children.length === 1 ? "" : "s"} (needs ${need})`);
    }
  });
  return problems;
}

/**
 * Whether the model's RAW <math> markup was well-formed. The HTML parser
 * silently repairs unclosed and misnested tags by moving content around —
 * producing a structurally "valid" tree that renders scrambled, which the
 * arity check above can no longer see. XML parsing is strict, so running
 * each raw <math> block through it catches exactly that family. Checked
 * against the raw string because the damage is invisible after parsing.
 */
function rawMathIsWellFormed(rawHtml) {
  const blocks = rawHtml.match(/<math[\s\S]*?<\/math>/gi) || [];
  return blocks.every((block) => {
    // Numeric/character entities are fine either way; named HTML entities
    // (&nbsp;) aren't defined in bare XML — neutralize so only STRUCTURE
    // can fail the parse.
    const neutral = block.replace(/&[a-zA-Z][a-zA-Z0-9]*;/g, "?");
    const doc = new DOMParser().parseFromString(neutral, "application/xml");
    return !doc.querySelector("parsererror");
  });
}

// ---------- Reading an API response ----------

function apiErrorMessage(payload, status) {
  if (payload && payload.error && payload.error.message) {
    return payload.error.message;
  }
  return `HTTP ${status}`;
}

/** Reads a response body once, returning both the raw text and a best-effort JSON parse. */
async function readResponseBody(response) {
  const raw = await response.text();
  let json = null;
  try {
    json = JSON.parse(raw);
  } catch (_err) {
    // Not JSON — leave json as null; callers use nonJsonDiagnostic() to explain why.
  }
  return { raw, json };
}
