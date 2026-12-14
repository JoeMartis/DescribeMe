"use strict";

// The page's CSP (index.html) allows two things only the flagged features
// need: 'wasm-unsafe-eval', for the learner PDF's typesetter, and connect-src
// 'self', to fetch it, its fonts and its speech rules. Without the flag they
// are taken back here, first thing: a second CSP meta adds a second policy,
// and the browser enforces both, so what this one leaves out is refused.
if (!new URLSearchParams(location.search).has("learner-downloads")) {
  const strict = document.createElement("meta");
  strict.httpEquiv = "Content-Security-Policy";
  strict.content = "script-src 'self'; connect-src https://parley.api.mit.edu https://api.anthropic.com";
  document.head.appendChild(strict);
}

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

function currentVerbosity() {
  // Default is Concise (index 0), not Standard — even Opus, the most
  // succinct model, still needed the "Shorter" revision at least once at
  // Standard, and Sonnet/Haiku typically needed it twice.
  return VERBOSITY_LEVELS[Number(els.verbosity.value)] || VERBOSITY_LEVELS[0];
}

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

// ---------- Cost estimation (rough, display only — see below) ----------
//
// These numbers exist to give a ballpark per-slide cost in the model picker,
// nothing more. Real usage depends on the actual image and how much text
// Claude writes, and can vary a lot from slide to slide. Do not use this for
// budgeting — it's an estimate for one hypothetical "average" slide.

// Anthropic's published rule of thumb for image tokens is roughly
// (width_px * height_px) / 750. Uploads are capped at MAX_IMAGE_EDGE on the
// long edge, so a representative resized slide (~1568x980, a common
// presentation aspect ratio) lands around this many image tokens. Many
// slides are smaller than the cap and would cost less than this estimate.
const ESTIMATED_IMAGE_TOKENS = 1200;

const TOKENS_PER_WORD_ESTIMATE = 1.35;

function estimateTokenCount(text) {
  return Math.round(text.trim().split(/\s+/).filter(Boolean).length * TOKENS_PER_WORD_ESTIMATE);
}

// Pricing in USD per million tokens, matching the model picker below.
// Per Parley's own cost guidance (parley-docs.mit.edu/cost-guidance) — these
// are the rates actually configured in Parley, which can differ from
// Anthropic's first-party API pricing.
const MODEL_PRICING = {
  "claude-haiku-4-5": { inputPerMTok: 1.0, outputPerMTok: 5.0 },
  "claude-sonnet-5": { inputPerMTok: 2.0, outputPerMTok: 10.0 },
  "claude-opus-5": { inputPerMTok: 5.0, outputPerMTok: 25.0 },
};

function estimateAverageSlideCostUsd(modelId, verbosity) {
  const pricing = MODEL_PRICING[modelId];
  if (!pricing) return null;
  const promptTokens =
    estimateTokenCount(SYSTEM_PROMPT) +
    estimateTokenCount(PREVIOUS_VISUAL_RULES) +
    estimateTokenCount(verbosity.promptAddendum) +
    estimateTokenCount(USER_INSTRUCTION_TEXT);
  // Every slide but a segment's first goes with the one before it: its image
  // and its description, about one description's length. A slide identical
  // to the one before costs nothing, which this leaves out.
  const slideTokens = 2 * ESTIMATED_IMAGE_TOKENS + verbosity.estimatedOutputTokens;
  const inputRate = pricing.inputPerMTok / 1e6;
  const outputCost = verbosity.estimatedOutputTokens * (pricing.outputPerMTok / 1e6);

  // A Parley key gets prompt caching whether or not we ask for it, and cached
  // tokens are not billed at the plain input rate — so an estimate that
  // ignored it would sit noticeably below the measured total that replaces it.
  // What Parley's default breakpoints mean for a batch of slides:
  //   - the prompt is written once and read back on every slide after the
  //     first, at a tenth of the rate;
  //   - the image sits after the last-turn breakpoint and is different every
  //     time, so it is written at the 1-hour premium and never read back.
  // The second is the expensive half, and it is the reason this is not simply
  // a discount. See the note above readUsage().
  if (!keyIsAnthropic(els.apiKey.value)) {
    return (
      promptTokens * inputRate * CACHE_READ_RATE_MULTIPLIER +
      slideTokens * inputRate * CACHE_WRITE_RATE_MULTIPLIER["1h"] +
      outputCost
    );
  }
  return (promptTokens + slideTokens) * inputRate + outputCost;
}

function formatUsd(amount, decimals) {
  // These are sub-cent amounts — show enough precision to distinguish the
  // three models without implying false accuracy.
  return `$${amount.toFixed(decimals == null ? 4 : decimals)}`;
}

// ---------- Actual cost, from what the API reports back ----------
//
// The estimate above is a guess made before the request. Every response also
// carries a `usage` block saying what was really billed, so once a slide has
// been described there is no reason to keep showing a guess.
//
// This matters more than it looks, because caching is in play. MIT Parley
// turns prompt caching on by default (parley-docs.mit.edu/prompt-caching) and
// inserts breakpoints at the system prompt and the last turn — we send no
// cache_control of our own and no x-parley-v1-cache header, so that default
// applies to every request from here. A direct Anthropic key caches nothing,
// since the Messages API only caches where a cache_control marker asks it to.
// Either way the estimate is wrong: cached tokens are not billed at the plain
// input rate.

// Cache token rates, as multiples of the model's ordinary input rate. A read
// is a tenth of an input token; a write is a premium over one, and which
// premium depends on the entry's lifetime — 1.25x for the 5-minute window,
// 2x for the 1-hour one. Parley's default for Claude models is 1 hour.
const CACHE_READ_RATE_MULTIPLIER = 0.1;
const CACHE_WRITE_RATE_MULTIPLIER = { "5m": 1.25, "1h": 2 };

// The two things the hint under the cost chip has to be able to say. Which one
// is on screen depends on whether anything has actually been billed yet, so
// the chip and the hint can never disagree about what kind of number it is.
const COST_HINT = {
  estimate: {
    lead: "Estimates only",
    body:
      "— actual cost varies with the image and how much text Claude generates. They count prose, " +
      "so a visual carrying several equations can run several times higher: MathML markup is " +
      "verbose. Good for comparing the " +
      "three models, not for budgeting.",
  },
  billed: {
    lead: "Measured, not estimated",
    body:
      "— the total above is what the API reported for the requests this session actually sent, " +
      "and each described slide carries its own figure. Anything introduced with “roughly” is " +
      "still an estimate.",
  },
};

/**
 * Normalize the `usage` block of a Messages API response.
 *
 * Note what `input_tokens` is: the UNCACHED REMAINDER, not the whole prompt.
 * The prompt's real size is input + cache_creation + cache_read, which is why
 * a cached request can report a few hundred input tokens for a prompt of
 * several thousand. Summing the three is the only way to get the true figure.
 *
 * The cache fields are absent on a response that used no caching, so every
 * one of them is read defensively — a missing field is zero, not a failure.
 */
function readUsage(payload) {
  const u = payload && typeof payload.usage === "object" && payload.usage ? payload.usage : null;
  if (!u) return null;
  const n = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
  // cache_creation breaks the write down by TTL when the server sends it.
  // Without it we cannot tell a 1.25x write from a 2x one, so we assume the
  // 1-hour window — Parley's default, and the more expensive of the two, so
  // the number errs high rather than flattering the bill.
  const byTtl = u.cache_creation && typeof u.cache_creation === "object" ? u.cache_creation : null;
  const write5m = n(byTtl && byTtl.ephemeral_5m_input_tokens);
  const write1h = n(byTtl && byTtl.ephemeral_1h_input_tokens);
  const writeTotal = n(u.cache_creation_input_tokens);
  return {
    inputTokens: n(u.input_tokens),
    outputTokens: n(u.output_tokens),
    cacheReadTokens: n(u.cache_read_input_tokens),
    cacheWriteTokens: writeTotal,
    // Fall back to attributing the whole write to the 1-hour bucket when the
    // breakdown is missing or does not add up to the total it breaks down.
    cacheWrite5mTokens: write5m + write1h === writeTotal ? write5m : 0,
    cacheWrite1hTokens: write5m + write1h === writeTotal ? write1h : writeTotal,
  };
}

/** What a single request actually cost, in USD, or null on an unpriced model. */
function usageCostUsd(usage, modelId) {
  const pricing = MODEL_PRICING[modelId];
  if (!pricing || !usage) return null;
  const inputRate = pricing.inputPerMTok / 1e6;
  return (
    usage.inputTokens * inputRate +
    usage.cacheReadTokens * inputRate * CACHE_READ_RATE_MULTIPLIER +
    usage.cacheWrite5mTokens * inputRate * CACHE_WRITE_RATE_MULTIPLIER["5m"] +
    usage.cacheWrite1hTokens * inputRate * CACHE_WRITE_RATE_MULTIPLIER["1h"] +
    usage.outputTokens * (pricing.outputPerMTok / 1e6)
  );
}

/**
 * Parley puts the billed cost of a non-streaming request in a response header.
 * It is the authoritative number where it arrives — but it is a custom header
 * on a cross-origin response, so the browser only lets us read it if Parley
 * lists it in Access-Control-Expose-Headers. When it doesn't, this is null and
 * the figure computed from `usage` stands in. Both are shown the same way; the
 * detail line says which one is on screen.
 */
function reportedCostUsd(response) {
  const header = response.headers.get("x-parley-v1-cost");
  if (!header) return null;
  const value = parseFloat(header.replace(/^\$/, ""));
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Everything billed since the page was opened.
 *
 * Deliberately separate from the per-slide figures, and deliberately
 * monotonic: refining a slide five times and undoing all five costs five
 * requests' worth of money, and a ledger that a click of Undo could reduce
 * would be lying about the bill. Opening a saved project does not restore it —
 * the label says "this session", and nothing in the file was billed to it.
 */
const spend = {
  requests: 0,
  usd: 0,
  measured: true, // false once any request came back on a model we have no rate for
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  models: new Set(),
};

function recordSpend(usage, modelId, headerCost) {
  spend.requests += 1;
  spend.models.add(modelId);
  spend.inputTokens += usage.inputTokens;
  spend.outputTokens += usage.outputTokens;
  spend.cacheReadTokens += usage.cacheReadTokens;
  spend.cacheWriteTokens += usage.cacheWriteTokens;
  const cost = headerCost != null ? headerCost : usageCostUsd(usage, modelId);
  if (cost == null) spend.measured = false;
  else spend.usd += cost;
}

function formatTokens(n) {
  return n.toLocaleString();
}

function setCostHint(hint) {
  els.costHintLead.textContent = hint.lead;
  els.costHint.textContent = hint.body;
}

/** One slide's token counts, in a sentence. */
function describeUsage(usage) {
  if (!usage) return "no usage reported";
  const parts = [
    `${formatTokens(usage.inputTokens)} input`,
    `${formatTokens(usage.outputTokens)} output`,
  ];
  // Only worth saying where it happened. On a request that used no caching
  // both are zero and the two numbers above are the whole story.
  if (usage.cacheReadTokens) parts.push(`${formatTokens(usage.cacheReadTokens)} read from cache`);
  if (usage.cacheWriteTokens) parts.push(`${formatTokens(usage.cacheWriteTokens)} written to cache`);
  return `${parts.join(", ")} tokens`;
}

/** The usage/cost fields of one slide in an imported project file, or blanks. */
function sanitizeSavedUsage(saved) {
  const blank = { usage: null, costUsd: null, costMeasured: false };
  const u = saved && typeof saved.usage === "object" && saved.usage ? saved.usage : null;
  if (!u) return blank;
  const fields = [
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "cacheWrite5mTokens",
    "cacheWrite1hTokens",
  ];
  const usage = {};
  for (const key of fields) {
    if (!Number.isFinite(u[key]) || u[key] < 0) return blank;
    usage[key] = u[key];
  }
  return {
    usage,
    costUsd: Number.isFinite(saved.costUsd) && saved.costUsd >= 0 ? saved.costUsd : null,
    costMeasured: !!saved.costMeasured,
  };
}

/**
 * The cache line under the cost chip. Its job is to answer one question the
 * usage numbers alone don't: is caching doing anything, or is every request
 * paying the write premium on a prefix nothing ever reads back?
 */
function cacheSummaryLine() {
  if (spend.cacheWriteTokens === 0 && spend.cacheReadTokens === 0) {
    return "No prompt caching on these requests.";
  }
  const parts = [
    `${formatTokens(spend.cacheReadTokens)} tokens read from cache`,
    `${formatTokens(spend.cacheWriteTokens)} written`,
  ];
  // Writes with no reads across several requests is the expensive shape: the
  // breakpoint is landing after content that never repeats, so the premium is
  // paid every time and never earned back.
  if (spend.cacheReadTokens === 0 && spend.requests > 1) {
    return `${parts.join(", ")} — nothing has been read back yet, so the write premium is not being earned.`;
  }
  return `${parts.join(", ")}.`;
}

// ---------- Elements ----------

const els = {
  // onboarding
  onboarding: document.getElementById("onboarding"),
  onboardKey: document.getElementById("onboardKey"),
  onboardKeyToggle: document.getElementById("onboardKeyToggle"),
  onboardModels: document.getElementById("onboardModels"),
  onboardError: document.getElementById("onboardError"),
  onboardResize: document.getElementById("onboardResize"),
  onboardStart: document.getElementById("onboardStart"),
  onboardSkip: document.getElementById("onboardSkip"),
  versionBadgeOnboard: document.getElementById("versionBadgeOnboard"),

  // shell
  app: document.getElementById("app"),
  versionBadge: document.getElementById("versionBadge"),
  batchName: document.getElementById("batchName"),
  batchSummary: document.getElementById("batchSummary"),
  settingsChip: document.getElementById("settingsChip"),
  settingsChipBadge: document.getElementById("settingsChipBadge"),
  costChipLabel: document.getElementById("costChipLabel"),
  costChipValue: document.getElementById("costChipValue"),
  costDetail: document.getElementById("costDetail"),
  costHintLead: document.getElementById("costHintLead"),
  costHint: document.getElementById("costHint"),
  exportBtn: document.getElementById("exportBtn"),
  exportBtnLabel: document.getElementById("exportBtnLabel"),
  learnerBtn: document.getElementById("learnerBtn"),
  learnerDialog: document.getElementById("learnerDialog"),
  learnerClose: document.getElementById("learnerClose"),
  learnerCount: document.getElementById("learnerCount"),
  learnerHtmlBtn: document.getElementById("learnerHtmlBtn"),
  learnerPdfBtn: document.getElementById("learnerPdfBtn"),
  learnerPdfAltBtn: document.getElementById("learnerPdfAltBtn"),
  learnerStatus: document.getElementById("learnerStatus"),
  learnerError: document.getElementById("learnerError"),
  exportResize: document.getElementById("exportResize"),
  exportHeadingLevel: document.getElementById("exportHeadingLevel"),
  exportBatchHeading: document.getElementById("exportBatchHeading"),
  exportSlideCounts: document.getElementById("exportSlideCounts"),

  // rail
  railList: document.getElementById("railList"),
  railCount: document.getElementById("railCount"),
  railAddBtn: document.getElementById("railAddBtn"),
  railAddMenu: document.getElementById("railAddMenu"),
  railMoreBtn: document.getElementById("railMoreBtn"),
  railMoreMenu: document.getElementById("railMoreMenu"),
  railVideoItem: document.getElementById("railVideoItem"),
  folderInput: document.getElementById("folderInput"),
  railFolderInput: document.getElementById("railFolderInput"),
  railEmpty: document.getElementById("railEmpty"),
  railFileInput: document.getElementById("railFileInput"),
  railTranscripts: document.getElementById("railTranscripts"),
  railTranscriptsCount: document.getElementById("railTranscriptsCount"),
  railTranscriptsTitle: document.getElementById("railTranscriptsTitle"),
  transcriptList: document.getElementById("transcriptList"),
  newBatchBtn: document.getElementById("newBatchBtn"),
  railSaveBtn: document.getElementById("railSaveBtn"),
  railSort: document.getElementById("railSort"),
  railSortText: document.getElementById("railSortText"),
  railSortBtn: document.getElementById("railSortBtn"),
  progressCard: document.getElementById("progressCard"),
  progressLabel: document.getElementById("progressLabel"),
  progressFill: document.getElementById("progressFill"),
  stopBtn: document.getElementById("stopBtn"),
  describeCard: document.getElementById("describeCard"),
  describeCardTitle: document.getElementById("describeCardTitle"),
  describeCardBody: document.getElementById("describeCardBody"),
  describeBtn: document.getElementById("describeBtn"),

  // detail
  detail: document.getElementById("detail"),
  emptyState: document.getElementById("emptyState"),
  detailPane: document.getElementById("detailPane"),
  dropZone: document.getElementById("dropZone"),
  fileInput: document.getElementById("fileInput"),
  statusMessage: document.getElementById("statusMessage"),
  errorMessage: document.getElementById("errorMessage"),

  // settings dialog
  settingsDialog: document.getElementById("settingsDialog"),
  settingsClose: document.getElementById("settingsClose"),
  settingsDone: document.getElementById("settingsDone"),
  apiKey: document.getElementById("apiKey"),
  toggleKeyVisibility: document.getElementById("toggleKeyVisibility"),
  model: document.getElementById("model"),
  verbosity: document.getElementById("verbosity"),
  verbosityValue: document.getElementById("verbosityValue"),
  verbosityHint: document.getElementById("verbosityHint"),
  systemPromptPreview: document.getElementById("systemPromptPreview"),
  clearStoredKey: document.getElementById("clearStoredKey"),

  // video capture dialog
  videoBtn: document.getElementById("videoBtn"),
  videoBtnEmpty: document.getElementById("videoBtnEmpty"),
  videoDialog: document.getElementById("videoDialog"),
  videoClose: document.getElementById("videoClose"),
  videoInput: document.getElementById("videoInput"),
  videoFileName: document.getElementById("videoFileName"),
  transcriptBtn: document.getElementById("transcriptBtn"),
  transcriptInput: document.getElementById("transcriptInput"),
  transcriptHint: document.getElementById("transcriptHint"),
  videoStage: document.getElementById("videoStage"),
  videoEl: document.getElementById("videoEl"),
  videoPlayPause: document.getElementById("videoPlayPause"),
  videoPlayIcon: document.getElementById("videoPlayIcon"),
  videoPauseIcon: document.getElementById("videoPauseIcon"),
  videoBack: document.getElementById("videoBack"),
  videoFwd: document.getElementById("videoFwd"),
  videoScrub: document.getElementById("videoScrub"),
  videoTimeInput: document.getElementById("videoTimeInput"),
  videoRate: document.getElementById("videoRate"),
  videoMute: document.getElementById("videoMute"),
  videoSoundOnIcon: document.getElementById("videoSoundOnIcon"),
  videoSoundOffIcon: document.getElementById("videoSoundOffIcon"),
  videoVolume: document.getElementById("videoVolume"),
  videoCapture: document.getElementById("videoCapture"),
  videoCaptureDescribe: document.getElementById("videoCaptureDescribe"),
  videoCaptureOcr: document.getElementById("videoCaptureOcr"),
  videoCropBtn: document.getElementById("videoCropBtn"),
  videoCropOverlay: document.getElementById("videoCropOverlay"),
  videoCropRect: document.getElementById("videoCropRect"),
  videoInputLabel: document.getElementById("videoInputLabel"),
  videoError: document.getElementById("videoError"),
  videoStatus: document.getElementById("videoStatus"),

  // projects dialog
  projectsBtn: document.getElementById("projectsBtn"),
  projectsDialog: document.getElementById("projectsDialog"),
  projectsClose: document.getElementById("projectsClose"),
  saveProjectBtn: document.getElementById("saveProjectBtn"),
  importProjectInput: document.getElementById("importProjectInput"),
  saveProjectHint: document.getElementById("saveProjectHint"),
  projectsError: document.getElementById("projectsError"),
  projectsStatus: document.getElementById("projectsStatus"),
  settingsStatus: document.getElementById("settingsStatus"),
  projectList: document.getElementById("projectList"),
  projectsEmpty: document.getElementById("projectsEmpty"),
  // shared project folders (behind the ?learner-downloads flag)
  folderSection: document.getElementById("folderSection"),
  folderIntro: document.getElementById("folderIntro"),
  chooseFolderBtn: document.getElementById("chooseFolderBtn"),
  allowFolderBtn: document.getElementById("allowFolderBtn"),
  folderStateText: document.getElementById("folderStateText"),
  folderReady: document.getElementById("folderReady"),
  folderUserName: document.getElementById("folderUserName"),
  saveToFolderBtn: document.getElementById("saveToFolderBtn"),
  saveToFolderHint: document.getElementById("saveToFolderHint"),
  folderError: document.getElementById("folderError"),
  folderStatus: document.getElementById("folderStatus"),
  folderList: document.getElementById("folderList"),
  folderEmpty: document.getElementById("folderEmpty"),

  // templates
  railRowTemplate: document.getElementById("railRowTemplate"),
  detailTemplate: document.getElementById("detailTemplate"),
};

/** @type {Map<string, object>} jobId -> job */
const jobs = new Map();
let jobSeq = 0;
let batchRunning = false;
// What kind of run set batchRunning: "batch" (Describe all) or "single" (one
// slide's describe/retry/refine). Other pending slides are only genuinely
// "queued behind" a batch run — a single run leaves them untouched.
let runScope = null;
let cancelRequested = false;
let selectedJobId = null;
let editMode = null; // null | "preview" | "source" — which edit surface, if any, is live
let currentProjectId = null; // set once the batch is saved as / loaded from a project
// Shared project folders (see "Shared project folders" below). Declared up
// here because markDirty — reachable from the first render — reads them.
let projectFolder = null; // the shared folder's FileSystemDirectoryHandle, once chosen
let folderPermission = "none"; // "none" | "prompt" | "granted"
// { dir, handle, saveId, conflict, since, savedSignature } — the lecture open from it.
// Its own savedSignature, apart from the batch-wide one: a save to the
// browser must not make the folder's autosave think the folder has it.
let folderLecture = null;
let pendingFolderRelink = null; // { dir, saveId } from an autosave, until the folder is allowed
let folderSaveTimer = null;
const inFlightControllers = new Set();

// ---------- Settings persistence ----------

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

// Not user-configurable — a fixed middle ground between processing a batch
// serially (slow) and firing every request at once (likely to trip rate
// limits and waste retries).
const BATCH_CONCURRENCY = 3;

function loadSettings() {
  const persistence = localStorage.getItem(STORAGE_KEYS.persistence) || "none";
  const radio = document.querySelector(
    `input[name="keyPersistence"][value="${persistence}"]`
  );
  if (radio) radio.checked = true;

  const savedResize = localStorage.getItem(STORAGE_KEYS.exportResize);
  if (savedResize !== null) els.exportResize.checked = savedResize === "1";
  const savedLevel = localStorage.getItem(STORAGE_KEYS.exportHeadingLevel);
  if (savedLevel && ["2", "3", "4"].includes(savedLevel)) els.exportHeadingLevel.value = savedLevel;
  const savedBatchHeading = localStorage.getItem(STORAGE_KEYS.exportBatchHeading);
  if (savedBatchHeading !== null) els.exportBatchHeading.checked = savedBatchHeading === "1";
  const savedCounts = localStorage.getItem(STORAGE_KEYS.exportSlideCounts);
  if (savedCounts !== null) els.exportSlideCounts.checked = savedCounts === "1";
  // The splash shows the same choice, so it has to start from the same value
  // rather than its own markup default.
  els.onboardResize.checked = els.exportResize.checked;

  // Gate ALL three fields on persistence mode, not just the key — reading
  // model/verbosity unconditionally meant a stale value left over in storage
  // (e.g. from before switching persistence back to "none") would silently
  // reapply on every load regardless of the user's current choice.
  if (persistence === "local" || persistence === "session") {
    const store = persistence === "local" ? localStorage : sessionStorage;
    els.apiKey.value = store.getItem(STORAGE_KEYS.key) || "";

    const savedModel = store.getItem(STORAGE_KEYS.model);
    if (savedModel) els.model.value = savedModel;

    const savedVerbosity = store.getItem(STORAGE_KEYS.verbosity);
    if (savedVerbosity) els.verbosity.value = savedVerbosity;
  }
}

function currentPersistenceMode() {
  const checked = document.querySelector('input[name="keyPersistence"]:checked');
  return checked ? checked.value : "none";
}

function persistSettings() {
  const mode = currentPersistenceMode();

  [STORAGE_KEYS.key, STORAGE_KEYS.model, STORAGE_KEYS.verbosity].forEach((k) => {
    localStorage.removeItem(k);
    sessionStorage.removeItem(k);
  });

  localStorage.setItem(STORAGE_KEYS.persistence, mode);

  if (mode === "local" || mode === "session") {
    const store = mode === "local" ? localStorage : sessionStorage;
    store.setItem(STORAGE_KEYS.key, els.apiKey.value);
    store.setItem(STORAGE_KEYS.model, els.model.value);
    store.setItem(STORAGE_KEYS.verbosity, els.verbosity.value);
  }
}

document
  .querySelectorAll('input[name="keyPersistence"]')
  .forEach((radio) => radio.addEventListener("change", persistSettings));

els.apiKey.addEventListener("input", () => {
  persistSettings();
  updateControls();
  // The no-key alert has exactly one cause, so the moment a key is typed
  // the complaint is stale — clear it instead of leaving it up until the
  // next describe attempt happens to overwrite it.
  if (els.apiKey.value.trim() && els.errorMessage.textContent === NO_KEY_ERROR) {
    setError("");
  }
});
els.model.addEventListener("input", () => {
  persistSettings();
  updateControls();
});
els.verbosity.addEventListener("input", () => {
  updateVerbosityDisplay();
  persistSettings();
  updateControls();
});

els.exportHeadingLevel.addEventListener("change", () => {
  localStorage.setItem(STORAGE_KEYS.exportHeadingLevel, els.exportHeadingLevel.value);
});
els.exportBatchHeading.addEventListener("change", () => {
  localStorage.setItem(STORAGE_KEYS.exportBatchHeading, els.exportBatchHeading.checked ? "1" : "0");
});
els.exportSlideCounts.addEventListener("change", () => {
  localStorage.setItem(STORAGE_KEYS.exportSlideCounts, els.exportSlideCounts.checked ? "1" : "0");
});

els.exportResize.addEventListener("change", () => {
  localStorage.setItem(STORAGE_KEYS.exportResize, els.exportResize.checked ? "1" : "0");
});

els.clearStoredKey.addEventListener("click", () => {
  [STORAGE_KEYS.key, STORAGE_KEYS.model, STORAGE_KEYS.verbosity].forEach((k) => {
    localStorage.removeItem(k);
    sessionStorage.removeItem(k);
  });
  localStorage.removeItem(STORAGE_KEYS.persistence);
  els.apiKey.value = "";
  document.querySelector('input[name="keyPersistence"][value="none"]').checked = true;
  // Announced inside the dialog: showModal() makes the page's status region
  // inert, so a message there would be neither heard nor seen right now.
  els.settingsStatus.textContent = "Stored API key cleared.";
  setStatus("Stored API key cleared.");
  updateControls();
});

// ---------- Settings dialog ----------

function openSettings() {
  els.settingsStatus.textContent = ""; // don't re-announce a stale confirmation
  els.settingsDialog.showModal();
  els.apiKey.focus();
}
function closeSettings() {
  els.settingsDialog.close();
}
els.settingsChip.addEventListener("click", openSettings);
els.settingsClose.addEventListener("click", closeSettings);
els.settingsDone.addEventListener("click", closeSettings);
els.settingsDialog.addEventListener("close", updateControls);

function wireKeyVisibilityToggle(input, button) {
  button.addEventListener("click", () => {
    const isPassword = input.type === "password";
    input.type = isPassword ? "text" : "password";
    button.setAttribute("aria-pressed", String(isPassword));
    button.textContent = isPassword ? "Hide" : "Show";
  });
}
wireKeyVisibilityToggle(els.apiKey, els.toggleKeyVisibility);
wireKeyVisibilityToggle(els.onboardKey, els.onboardKeyToggle);

// ---------- Status / error helpers ----------

function setStatus(message) {
  els.statusMessage.textContent = message;
}

const NO_KEY_ERROR = "Add your MIT Parley or Anthropic API key in settings first.";

function setError(message) {
  if (message) {
    els.errorMessage.textContent = message;
    els.errorMessage.hidden = false;
  } else {
    els.errorMessage.textContent = "";
    els.errorMessage.hidden = true;
  }
}

// ---------- Onboarding ----------

function showOnboarding() {
  els.onboarding.hidden = false;
  els.app.hidden = true;
  els.onboardKey.focus();
}

function showApp() {
  els.onboarding.hidden = true;
  els.app.hidden = false;
}

els.onboardStart.addEventListener("click", () => {
  const key = els.onboardKey.value.trim();
  if (!key) {
    els.onboardError.textContent = "Enter your MIT Parley or Anthropic key to continue, or choose \"I'll do this later\".";
    els.onboardError.hidden = false;
    els.onboardKey.focus();
    return;
  }
  els.onboardError.hidden = true;

  const persistence =
    document.querySelector('input[name="onboardPersistence"]:checked')?.value || "local";
  const model =
    document.querySelector('input[name="onboardModel"]:checked')?.value || "claude-sonnet-5";

  els.apiKey.value = key;
  els.model.value = model;
  const radio = document.querySelector(`input[name="keyPersistence"][value="${persistence}"]`);
  if (radio) radio.checked = true;

  persistSettings();
  localStorage.setItem(STORAGE_KEYS.onboarded, "1");
  finishOnboarding();
});

els.onboardSkip.addEventListener("click", () => {
  localStorage.setItem(STORAGE_KEYS.onboarded, "1");
  finishOnboarding();
});

function finishOnboarding() {
  // Carried on both exits, including "I'll do this later" — the checkbox was
  // on screen either way, so unticking it and then skipping should still mean
  // something. Written straight to storage like the settings copy, since it
  // is an export preference and not key material.
  els.exportResize.checked = els.onboardResize.checked;
  localStorage.setItem(STORAGE_KEYS.exportResize, els.exportResize.checked ? "1" : "0");

  showApp();
  updateVerbosityDisplay();
  updateControls();
  els.fileInput.focus();
}

function annotateOnboardingCosts() {
  const verbosity = VERBOSITY_LEVELS[0]; // matches the default verbosity below
  els.onboardModels.querySelectorAll("[data-model-cost]").forEach((span) => {
    const cost = estimateAverageSlideCostUsd(span.dataset.modelCost, verbosity);
    if (cost != null) span.textContent = formatUsd(cost);
  });
}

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

// ---------- Queue management ----------

function makeJobId() {
  jobSeq += 1;
  return `job-${jobSeq}`;
}

function jobList() {
  return [...jobs.values()];
}

// ---------- Segments ----------
// A segment is one recording's slides: those whose file names tie them to
// the same video (Cronin_S4 for Cronin_S4_00-06-29.png). Slides with no
// timestamp in their names, such as a deck exported from PowerPoint, make one
// segment of their own. Within a segment, rail order is the order shown.

function segmentKey(job) {
  if (job.videoName) return stemKey(job.videoName);
  // A folder's slides with no timestamp in their names: the folder is the
  // segment.
  return job.folderName ? `folder:${stemKey(job.folderName)}` : "";
}

/** A segment's name as the rail and the export show it. */
function segmentLabel(job) {
  return job.videoName || job.folderName || "Other slides";
}

/**
 * Keeps each segment's slides together, in rail order: segments in the order
 * each first appears, and slides in the order they already had within it.
 * The previous slide is the one above in the rail, so a slide moved among
 * another segment's would otherwise be described against a stranger's.
 * Returns whether anything moved.
 */
function groupBySegment() {
  const groups = new Map();
  for (const entry of jobs) {
    const key = segmentKey(entry[1]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  if (groups.size < 2) return false;
  const grouped = [...groups.values()].flat();
  const ids = [...jobs.keys()];
  if (grouped.every(([id], i) => id === ids[i])) return false;
  jobs.clear();
  for (const [id, job] of grouped) jobs.set(id, job);
  return true;
}

/** The slide shown just before this one in its segment, or null. */
function previousInSegment(job) {
  const list = jobList();
  const key = segmentKey(job);
  for (let i = list.indexOf(job) - 1; i >= 0; i -= 1) {
    if (segmentKey(list[i]) === key) return list[i];
  }
  return null;
}

/** The bytes a slide was uploaded as, to tell an identical image from one
    with a highlight added. */
function imageIdentity(job) {
  return job.originalBase64 || job.base64 || "";
}

/** A short fingerprint of a description, kept with the slide described after
    it, so a later edit or redo of this one can be noticed there. */
function textFingerprint(text) {
  let hash = 0x811c9dc5;
  const str = String(text || "");
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16);
}

/** The fingerprint of a slide's image, worked out once: the image never
    changes. It names the previous slide in a saved project, where slide ids
    are not kept. */
function imageFingerprint(job) {
  if (!job.imageFingerprint) {
    // Sampled: an image's base64 runs to megabytes, and a batch of hundreds
    // fingerprinted whole stalled the first render after a reload. A change
    // to a compressed image changes its bytes from that point on, so a
    // sample with the length tells two images apart. (Whether two images
    // are identical is decided by comparing them whole: imageIdentity.)
    const data = imageIdentity(job);
    const step = Math.max(1, Math.floor(data.length / 20000));
    let sample = "";
    for (let i = 0; i < data.length; i += step) sample += data[i];
    job.imageFingerprint = `${data.length}:${textFingerprint(sample + data.slice(-64))}`;
  }
  return job.imageFingerprint;
}

/**
 * The description a slide is sent with as its previous one. A previous slide
 * that was "Same as the previous visual." says nothing of the graph, so the
 * description it repeats is sent instead: the last in the segment before it
 * that says something.
 */
function contextHtml(prev) {
  const list = jobList();
  const key = segmentKey(prev);
  for (let i = list.indexOf(prev); i >= 0; i -= 1) {
    const j = list[i];
    if (segmentKey(j) !== key) continue;
    if (j.state !== "done" || isBlankDescription(j)) return null;
    if (!isSameAsPrevious(j)) return j.resultHtml;
  }
  return null;
}

/** The previous slide as a request sends it, its image and the description
    it stands for, or null when there is none to send. Not for a
    transcription, which is the same whatever came before. */
function contextFor(job, prev) {
  if (job.textOnly || !prev || prev.state !== "done" || !prev.base64) return null;
  const html = contextHtml(prev);
  return html ? { prev, html, base64: prev.base64, mediaType: prev.mediaType } : null;
}

/** What a description was written with in view: the previous slide's image,
    and its description too unless the two images were the same. */
function contextRecord(prev, html) {
  return { image: imageFingerprint(prev), html: html == null ? null : textFingerprint(html) };
}

/**
 * Whether the slide before this one has changed since this description was
 * written with it in view: edited, redone, or another slide in its place.
 * Such a description may describe a change that is no longer the change, or
 * be "Same as" a visual that is no longer before it.
 */
function previousChanged(job) {
  return previousStatus(job) !== null;
}

/**
 * "changed": the slide before has changed since this was written with it in
 * view. "missing": this was written without it, because it had not been
 * described yet (it failed, or the run was stopped), and it has been since,
 * so this may describe the whole graph where it should describe a change.
 * null: neither.
 */
function previousStatus(job) {
  const status = previousStatusUnchecked(job);
  // Looked at and kept, with the slide before as it is now: no longer a
  // question, until that slide changes again.
  const checked = job.contextFrom && job.contextFrom.checked;
  if (status && checked) {
    const now = previousMark(previousInSegment(job));
    if (now.image === checked.image && now.html === checked.html) return null;
  }
  return status;
}

/** The slide before as it stands: its image, and the description it would
    be sent with. A description kept against it is kept against this. */
function previousMark(prev) {
  return {
    image: prev ? imageFingerprint(prev) : null,
    html: prev && prev.state === "done" ? textFingerprint(contextHtml(prev) || "") : null,
  };
}

/** The question set aside for this description, as it is: the person read
    it with the slide before as that is now, and it stands. */
function keepAgainstPrevious(job) {
  if (!job.contextFrom || !previousStatusUnchecked(job)) return false;
  // A new record, not this one changed: history entries hold the old one.
  job.contextFrom = { ...job.contextFrom, checked: previousMark(previousInSegment(job)) };
  return true;
}

function previousStatusUnchecked(job) {
  const from = job.contextFrom;
  if (!from || job.state !== "done") return null;
  const prev = previousInSegment(job);
  if (!prev || imageFingerprint(prev) !== from.image) return "changed";
  // Only once the slide before can go with it: a "Same as" whose original
  // failed, or an image missing from the folder, cannot, and Describe again
  // would send it without it again, flagged again.
  if (from.missing) return contextFor(job, prev) ? "missing" : null;
  if (from.html == null) return null;
  return prev.state !== "done" || textFingerprint(contextHtml(prev)) !== from.html ? "changed" : null;
}

/** "Same as the previous visual.", written here for an identical image or by
    the model for a slide it saw had not changed. */
function isSameAsPrevious(job) {
  return !!job.sameAsPrevious || /^\s*Same as the previous visual\.?\s*$/i.test(job.resultText || "");
}

function selectedJob() {
  return selectedJobId ? jobs.get(selectedJobId) || null : null;
}

/** One place that decides how a job's state reads, for the rail and the detail pane. */
function jobStatusMeta(job) {
  switch (job.state) {
    case "pending":
      // "Queued" only means something once a batch is actually running and
      // waiting to reach this job — a single-slide run doesn't touch other
      // pending slides, so they stay "Ready".
      return batchRunning && runScope === "batch"
        ? { state: "pending", text: "Queued", dot: "" }
        : { state: "pending", text: "Ready", dot: "" };
    case "describing":
      return {
        state: "describing",
        text: job.attempt > 1 ? `Describing… (retry ${job.attempt - 1})` : "Describing…",
        dot: "dot-describing",
      };
    case "done":
      // Ahead of everything else, approval included: an approved slide is the
      // one about to be exported describing a change that may no longer be one.
      const previous = previousStatus(job);
      if (previous) {
        const what = previous === "missing" ? "described without the visual before it" : "the visual before it changed";
        return { state: "done", text: job.approved ? `Approved · check: ${what}` : `Check: ${what}`, dot: "dot-error" };
      }
      if (job.approved) return { state: "approved", text: "Approved", dot: "dot-approved" };
      // A hand-written description is never "described" — nothing described
      // it. It also skips "needs review": the person reviewing it is the
      // person who just wrote it.
      if (job.authored) {
        return isBlankDescription(job)
          ? { state: "done", text: "Writing…", dot: "dot-describing" }
          : { state: "done", text: "Written by you · not approved", dot: "dot-done" };
      }
      return { state: "done", text: "Described · needs review", dot: "dot-done" };
    case "error":
      return batchRunning && runScope === "batch"
        ? { state: "error", text: "Failed · retry once this batch finishes", dot: "dot-error" }
        : { state: "error", text: "Failed · needs a retry", dot: "dot-error" };
    case "canceled":
      return { state: "canceled", text: "Canceled", dot: "" };
    case "invalid":
      return { state: "invalid", text: "Couldn't prepare this image", dot: "dot-error" };
    default:
      return { state: job.state, text: job.state, dot: "" };
  }
}

function createRailRow(job) {
  const fragment = els.railRowTemplate.content.cloneNode(true);
  const li = fragment.querySelector("li");
  li.dataset.jobId = job.id;
  const row = li.querySelector(".rail-row");
  row.dataset.jobId = job.id;

  const thumb = row.querySelector(".rail-thumb");
  thumb.src = job.previewDataUrl;
  thumb.alt = "";

  // Slide exports share long prefixes — "M3_ASSIGNMENT_E…" tells you nothing
  // about which slide it is, and putting a batch in order is exactly what the
  // rail is for. The name gets two lines (see .rail-name), which fits a
  // typical export in full; title covers anything longer, and the row's
  // aria-label already carries the whole name for anyone who cannot hover.
  const nameEl = row.querySelector(".rail-name");
  nameEl.title = job.name;
  row.addEventListener("click", () => selectJob(job.id));

  li.querySelector(".js-move-up").addEventListener("click", () => moveJob(job.id, -1));
  li.querySelector(".js-move-down").addEventListener("click", () => moveJob(job.id, 1));
  wireRowDrag(li, job.id);

  els.railList.appendChild(fragment);
  job.railEl = els.railList.querySelector(`.rail-row[data-job-id="${job.id}"]`);
  renderRailRow(job);
}

// ---------- Reordering ----------
// Order is meaningful: it drives prev/next review, "Slide N of M", and the
// export. jobs is an insertion-ordered Map, so reordering means rebuilding
// its entries; the rail <li>s are then moved (appendChild relocates a live
// node) rather than recreated, keeping thumbnails and listeners intact.

/** Move a job to an absolute position in the batch (clamped). */
function moveJobTo(jobId, targetIndex) {
  const entries = [...jobs.entries()];
  const from = entries.findIndex(([id]) => id === jobId);
  if (from === -1) return;
  // Within its segment: the slide above is the one it is described against,
  // and a slide dragged among another segment's would only be put back.
  const key = segmentKey(entries[from][1]);
  const own = entries.map(([, job], i) => (segmentKey(job) === key ? i : -1)).filter((i) => i >= 0);
  const to = Math.max(own[0], Math.min(own[own.length - 1], targetIndex));
  if (to === from) return;
  // Otherwise renderAll below is blocked by the editMode guard and the
  // kicker/prev-next state goes stale until the edit is saved.
  commitPendingEdit();
  const [entry] = entries.splice(from, 1);
  entries.splice(to, 0, entry);
  jobs.clear();
  for (const [id, job] of entries) jobs.set(id, job);
  // Re-appending a connected <li> removes and re-inserts it, which evicts
  // keyboard focus from the chevron that was just pressed — remember it so
  // repeated moves don't dump focus to <body> after every press.
  const active = document.activeElement;
  const focusSel = active?.classList?.contains("js-move-up")
    ? ".js-move-up"
    : active?.classList?.contains("js-move-down")
      ? ".js-move-down"
      : null;
  const focusLi = focusSel ? active.closest("li") : null;
  for (const [, job] of entries) {
    const li = job.railEl?.closest("li");
    if (li) els.railList.appendChild(li);
  }
  renderAll();
  if (focusLi) {
    const preferred = focusLi.querySelector(focusSel);
    const sibling = focusLi.querySelector(
      focusSel === ".js-move-up" ? ".js-move-down" : ".js-move-up"
    );
    // The pressed chevron may have just become disabled (row reached an
    // end) — land on its sibling so the keyboard user stays in place.
    (preferred && !preferred.disabled ? preferred : sibling)?.focus();
  }
  // After renderAll: updateOverallStatus writes the batch summary to the
  // same live region, so announce the move last to win the region.
  setStatus(`${jobs.get(jobId).name} moved to position ${to + 1} of ${jobs.size}.`);
}

/** Move a job one step up (-1) or down (+1). */
function moveJob(jobId, delta) {
  const ids = [...jobs.keys()];
  const idx = ids.indexOf(jobId);
  if (idx === -1) return;
  moveJobTo(jobId, idx + delta);
}

// ---------- Sorting by slide position ----------
// The video team's exporter writes each slide's position in its video into
// the file name, and slides arrive in whatever order the files were picked.
// The rail offers to put them in position order. It never does it unasked:
// a batch may already have been arranged by hand.

// What Undo needs: the order before the sort, and the order the sort made.
// Undo is offered only while the batch is still in exactly the sorted
// order — the first hand move, added slide or removed one retires it.
let sortUndo = null;

/** Compare video names the way a person reads them: S2 before S10. */
function compareNatural(a, b) {
  return String(a || "").localeCompare(String(b || ""), undefined, { numeric: true, sensitivity: "base" });
}

/**
 * The batch's ids in slide-position order, or null when there is nothing to
 * sort — fewer than two slides carry a position.
 *
 * Only slides that carry a position move, and only among the places those
 * slides already hold; a hand-taken screenshot in the middle of the batch
 * stays exactly where it was. Within that, slides group by video, so the
 * fifth slide of one section does not land between the fourth and fifth of
 * another, and ties fall to the time in the video.
 */
function positionOrder() {
  const ids = [...jobs.keys()];
  const slots = ids.map((id, i) => (Number.isInteger(jobs.get(id).slidePosition) ? i : -1)).filter((i) => i >= 0);
  if (slots.length < 2) return null;
  const sorted = slots
    .map((i) => jobs.get(ids[i]))
    .sort(
      (a, b) =>
        compareNatural(a.videoName, b.videoName) ||
        a.slidePosition - b.slidePosition ||
        (a.captureSeconds || 0) - (b.captureSeconds || 0)
    );
  const out = ids.slice();
  slots.forEach((slot, k) => (out[slot] = sorted[k].id));
  // Each segment kept together, otherwise the rail groups them again on the
  // next redraw, undoing the sort while the status says it sorted. Segments
  // go in the sorted order too (S2 before S3, whichever was added first):
  // the move arrows and drag keep a slide inside its segment, so this is
  // the one way segments are put in order.
  // A segment stands where its first slide with a position now does; one
  // with none, where its first slide is.
  const rank = new Map();
  const positioned = new Set(slots.map((i) => ids[i]));
  for (const pass of [true, false]) {
    out.forEach((id, i) => {
      const key = segmentKey(jobs.get(id));
      if (!rank.has(key) && (!pass || positioned.has(id))) rank.set(key, i);
    });
  }
  return out
    .map((id, i) => [id, i])
    .sort((x, y) => rank.get(segmentKey(jobs.get(x[0]))) - rank.get(segmentKey(jobs.get(y[0]))) || x[1] - y[1])
    .map(([id]) => id);
}

function sameOrder(a, b) {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/** Put the batch in this order. The ids must be exactly the batch's ids. */
function setJobOrder(order) {
  commitPendingEdit();
  const entries = order.map((id) => [id, jobs.get(id)]);
  jobs.clear();
  for (const [id, job] of entries) jobs.set(id, job);
  for (const [, job] of entries) {
    const li = job.railEl?.closest("li");
    if (li) els.railList.appendChild(li);
  }
  renderAll();
}

function sortByPosition() {
  const current = [...jobs.keys()];
  if (sortUndo && sameOrder(current, sortUndo.after)) {
    setJobOrder(sortUndo.before);
    sortUndo = null;
    setStatus("Put the slides back in the order they were in.");
    return;
  }
  const target = positionOrder();
  if (!target || sameOrder(target, current)) return;
  sortUndo = { before: current, after: target };
  setJobOrder(target);
  setStatus("Sorted the slides by their position in the video.");
}

/**
 * The offer to sort, or to undo one — shown only when either would do
 * something. Not disabled during a batch: the move arrows and dragging
 * aren't either, and a reorder mid-batch is already something the rail
 * allows.
 */
function renderSortOffer() {
  const current = [...jobs.keys()];
  if (sortUndo && !sameOrder(current, sortUndo.after)) sortUndo = null;

  if (sortUndo) {
    els.railSortText.textContent = "Sorted by slide position.";
    els.railSortBtn.textContent = "Undo sort";
    els.railSort.hidden = false;
    return;
  }
  const target = positionOrder();
  if (!target || sameOrder(target, current)) {
    els.railSort.hidden = true;
    return;
  }
  const n = current.filter((id) => Number.isInteger(jobs.get(id).slidePosition)).length;
  els.railSortText.textContent = `${n} slides are numbered by their position in the video.`;
  els.railSortBtn.textContent = "Sort by position";
  els.railSort.hidden = false;
}

let draggedJobId = null;

function wireRowDrag(li, jobId) {
  li.addEventListener("dragstart", (e) => {
    draggedJobId = jobId;
    li.classList.add("is-dragging");
    e.dataTransfer.effectAllowed = "move";
    // Some browsers need data set for the drag to start at all.
    e.dataTransfer.setData("text/plain", jobId);
  });
  li.addEventListener("dragend", () => {
    draggedJobId = null;
    li.classList.remove("is-dragging");
  });
  li.addEventListener("dragover", (e) => {
    if (!draggedJobId || draggedJobId === jobId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
  });
  li.addEventListener("drop", (e) => {
    if (!draggedJobId || draggedJobId === jobId) return;
    e.preventDefault();
    // A slide moves within its own segment; dropped on another, it stays,
    // rather than jump to the edge of its own.
    if (segmentKey(jobs.get(draggedJobId)) !== segmentKey(jobs.get(jobId))) {
      setStatus("A slide moves within its own segment: the slide above it is the one it is described with.");
      return;
    }
    // Land before or after this row depending on which half was dropped on.
    const rect = li.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    const ids = [...jobs.keys()].filter((id) => id !== draggedJobId);
    const base = ids.indexOf(jobId);
    moveJobTo(draggedJobId, after ? base + 1 : base);
  });
}

/**
 * A slide's file name in its rail row, whole: the part every slide of its
 * segment shares (UCE_0004_M3_V3_S2_Selin_) quiet, the part that is this
 * slide's (00-00-05.png) plain. People find a slide by its name, and in a
 * segment the names differ only at the end.
 */
function renderRailName(job, nameEl) {
  const stem = job.videoName || "";
  let shared = "";
  if (stem && job.name.toLowerCase().startsWith(stem.toLowerCase())) {
    shared = job.name.slice(0, stem.length);
    // The separator after the stem goes with it.
    const next = job.name.charAt(stem.length);
    if (next === "_" || next === "-" || next === " ") shared += next;
  }
  const key = `${shared}|${job.name}`;
  if (nameEl.dataset.rendered === key) return;
  nameEl.dataset.rendered = key;
  nameEl.replaceChildren();
  if (shared) {
    const quiet = document.createElement("span");
    quiet.className = "rail-name-shared";
    quiet.textContent = shared;
    nameEl.append(quiet);
  }
  const own = document.createElement("span");
  own.className = "rail-name-own";
  own.textContent = job.name.slice(shared.length);
  nameEl.append(own);
}

function renderRailRow(job) {
  const row = job.railEl;
  if (!row) return;
  renderRailName(job, row.querySelector(".rail-name"));
  const meta = jobStatusMeta(job);
  row.dataset.state = meta.state;
  // A slide that carries transcript context names the transcript on its
  // row — a matched caption file lives on the slides it reached, not in a
  // separate list. Context from the video dialog (or from before a reload,
  // when the file itself is gone) is just "transcript".
  const source = job.transcriptContext ? transcriptFor(job) : null;
  // A slide past the cliff says so in words, not only in the edge colour.
  // Without this the only difference between a covered slide and one the
  // captions never reached is a 5px bar changing hue and a filename going
  // missing — nothing a screen reader conveys, and nothing visible in
  // greyscale.
  const gap = job.transcriptContext ? null : transcriptGapFor(job);
  const statusText = job.transcriptContext
    ? `${meta.text} · ${source ? middleEllipsis(source.name, 18) : "transcript"}`
    : gap
      ? `${meta.text} · no captions`
      : meta.text;
  const statusLabel = job.transcriptContext
    ? `${meta.text}, with transcript${source ? ` ${source.name}` : ""}`
    : gap
      ? `${meta.text}, no captions for this moment in ${gap.name}`
      : meta.text;
  const statusEl = row.querySelector(".rail-status");
  if (job.transcriptContext) {
    const tag = document.createElement("span");
    tag.className = "rail-transcript-tag";
    tag.textContent = source ? middleEllipsis(source.name, 18) : "transcript";
    statusEl.replaceChildren(`${meta.text} · `, tag);
  } else if (gap) {
    const tag = document.createElement("span");
    tag.className = "rail-transcript-gap";
    tag.textContent = "no captions";
    statusEl.replaceChildren(`${meta.text} · `, tag);
  } else {
    statusEl.textContent = statusText;
  }
  statusEl.title = source ? source.name : "";
  // The green edge is the at-a-glance cue that this slide has a transcript.
  // Three states, not two: has context, should have had context and didn't,
  // or was never in a transcript's scope at all. The middle one is the cliff.
  row.dataset.transcript = job.transcriptContext ? "yes" : transcriptGapFor(job) ? "gap" : "no";
  row.setAttribute("aria-current", String(job.id === selectedJobId));
  const dot = row.querySelector(".dot");
  dot.className = `dot ${meta.dot}`;
  row.setAttribute(
    "aria-label",
    `${job.name} — ${statusLabel}${job.id === selectedJobId ? ", currently open" : ""}`
  );
}

/** The workspace transcript that stamped this slide's context, if any. */
function transcriptFor(job) {
  return transcriptEntries().find((e) => e.attached.has(job.id)) || null;
}

/**
 * The loaded transcript whose name pairs with this slide, whether or not it
 * had captions to give it. transcriptFor() answers "what is attached"; this
 * answers "what should have been" — and the gap between the two is the case
 * that used to pass in silence.
 *
 * A captions file that stops before the recording does (a truncated export, a
 * partial transcript) leaves every later slide with no terminology grounding.
 * Those slides described fine, just worse, and nothing anywhere said why: the
 * slide showed no transcript line because it had none, and the unmatched
 * drawer skipped the file because it had matched *something*.
 */
function transcriptNamedFor(job) {
  return transcriptEntries().find((e) => jobMatchesTranscript(e, job)) || null;
}

/** How far a transcript's captions actually run, in seconds. */
function transcriptRunsThrough(entry) {
  return entry.cues.reduce((max, cue) => Math.max(max, cue.end), 0);
}

/** A slide whose name pairs with a loaded transcript that had no captions for
    its moment. Returns that transcript, or null. */
function transcriptGapFor(job) {
  if (job.transcriptContext) return null;
  return transcriptNamedFor(job);
}

/**
 * The transcripts loaded this session, listed under the slides with what
 * each one matched. Not persisted — the excerpts they stamped on slides are,
 * so after a reload the slides keep their context and this list is empty.
 */
/** "UB-CellBi…lls-00-02-23.srt": the tail is what tells two lecture files
 *  apart, so a long name loses its middle rather than its end. */
function middleEllipsis(text, max = 24) {
  if (text.length <= max) return text;
  const head = Math.ceil((max - 1) * 0.4);
  return `${text.slice(0, head)}…${text.slice(-(max - 1 - head))}`;
}

/**
 * The rail's list of transcripts that have NOT matched a slide. A matched
 * transcript is shown on the slides it reached instead — the rail row names
 * it, the detail pane carries Detach — so this list exists only while a
 * file needs attention, and costs no rail height otherwise.
 */
// How many unmatched files the drawer listed last time — a rise reopens it.
let unmatchedTranscriptsShown = 0;

function renderTranscripts() {
  els.transcriptList.replaceChildren();
  let shown = 0;
  let anyPartial = false;
  for (const entry of transcriptEntries()) {
    // Worked out live against the batch, so the row is right after slides
    // are added, removed or reloaded. Three outcomes for a slide whose NAME
    // matches this transcript: it got context from here; it already had
    // context from elsewhere (the video dialog's own transcript); or its
    // time fell outside every caption. Only the last used to be reported
    // as "no match", which sent people off to rename files that were
    // named correctly.
    const byName = jobList().filter((job) => jobMatchesTranscript(entry, job));
    const attachedJobs = byName.filter((job) => job.transcriptContext && entry.attached.has(job.id));
    const hadOther = byName.filter((job) => job.transcriptContext && !entry.attached.has(job.id));
    const noCaptions = byName.filter((job) => !job.transcriptContext);
    // A transcript that reached every slide it names has nothing to report.
    // One that reached SOME of them used to be treated the same way — the
    // partial case fell through "shown on its slides" and the slides it
    // missed showed nothing, which is how a captions file that stops halfway
    // through a lecture went unnoticed. Partial coverage is now a row.
    //
    // Both halves of this condition matter: a transcript that names no slide
    // at all has an empty noCaptions too, so testing that alone silently
    // dropped the "No match" row this list was built for.
    if (byName.length > 0 && noCaptions.length === 0) continue;
    const partial = attachedJobs.length > 0 || hadOther.length > 0;
    if (partial) anyPartial = true;
    shown += 1;
    const lastEnd = transcriptRunsThrough(entry);

    const li = document.createElement("li");
    li.className = "transcript-item";
    li.dataset.matched = partial ? "partial" : "no";

    const dot = document.createElement("span");
    dot.className = partial ? "dot dot-partial" : "dot dot-unmatched";
    dot.setAttribute("aria-hidden", "true");

    const text = document.createElement("span");
    text.className = "rail-text";
    const name = document.createElement("span");
    name.className = "rail-name";
    name.textContent = middleEllipsis(entry.name);
    name.title = entry.name;
    const status = document.createElement("span");
    status.className = "rail-status";
    const clocks = (list) => {
      const shown = list.slice(0, 3).map((job) => formatClock(job.captureSeconds));
      return shown.join(", ") + (list.length > 3 ? ` and ${list.length - 3} more` : "");
    };
    // A concrete example beats a placeholder: "…_HH-MM-SS" got copied into
    // filenames literally. The time is one this transcript actually covers.
    const middle = entry.cues[Math.floor(entry.cues.length / 2)];
    const example = `${entry.baseStem}_${formatStampForName(middle ? middle.start : 0)}.png`;
    if (partial) {
      // The cliff, stated as a count and a boundary rather than a list of
      // times: with eight missed slides the times are noise, and "where do
      // the captions stop" is the question that leads to the fix.
      const covered = attachedJobs.length + hadOther.length;
      const n = noCaptions.length;
      status.append(
        `${n} of ${covered + n} slide${covered + n === 1 ? "" : "s"} got no captions`,
        document.createElement("br"),
        // Short enough to survive the row's two-line clamp — the trailing
        // clause that used to sit here was cut off mid-word.
        `captions run through ${formatClock(lastEnd)}`
      );
    } else if (noCaptions.length > 0) {
      // The name is right; the time is not covered. Say so, with the times
      // and how far the captions run, so the fix is obvious.
      status.append(
        `Name matches, but no captions near ${clocks(noCaptions)}`,
        document.createElement("br"),
        `captions run through ${formatClock(lastEnd)}`
      );
    } else {
      // Two short lines: the verdict, then the one fact that fixes it.
      status.append("No match", document.createElement("br"), `expects slides named like ${example}`);
    }
    text.append(name, status);

    const detach = document.createElement("button");
    detach.type = "button";
    detach.className = "transcript-detach";
    detach.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
    // On a partial row this button would strip the slides that DID get
    // captions — the opposite of what someone reading "8 of 20 got none"
    // is after. Same control, but it says what it will cost.
    const reached = attachedJobs.length + hadOther.length;
    if (partial) {
      detach.setAttribute(
        "aria-label",
        `Detach transcript ${entry.name} — removes captions from the ${reached} slide${reached === 1 ? "" : "s"} that have them`
      );
      detach.title = `Detach — removes captions from the ${reached} slide${reached === 1 ? "" : "s"} that have them`;
    } else {
      detach.setAttribute("aria-label", `Detach transcript ${entry.name}`);
      detach.title = "Detach";
    }
    detach.addEventListener("click", () => detachTranscript(entry));

    li.append(dot, text, detach);
    els.transcriptList.appendChild(li);
  }
  els.railTranscripts.hidden = shown === 0;
  els.railTranscriptsCount.textContent = shown > 0 ? String(shown) : "";
  // A partially-covered transcript is not "unmatched" — it matched, and then
  // ran out. Calling it unmatched sends someone to check filenames that are
  // already correct, which is the wrong end of the problem.
  els.railTranscriptsTitle.textContent = anyPartial ? "Transcripts to check" : "Unmatched transcripts";
  // A newly unmatched file is the thing this drawer exists for, so it opens
  // for one; a drawer someone closed stays closed otherwise.
  if (shown > unmatchedTranscriptsShown) els.railTranscripts.open = true;
  unmatchedTranscriptsShown = shown;
}

/** Does this slide's name (or recorded source video) point at this transcript? */
function jobMatchesTranscript(entry, job) {
  const stems = new Set(entry.stems.map(stemKey));
  if (job.videoName && Number.isFinite(job.captureSeconds) && stems.has(stemKey(job.videoName))) return true;
  // Otherwise ask the file name — every reading of it, not just the first,
  // so a slide whose name could split two ways pairs with whichever video
  // is actually loaded. See nameReadings.
  return !!readingForStems(job.name, stems);
}

function detachTranscript(entry) {
  for (const [key, value] of workspaceTranscripts) if (value === entry) workspaceTranscripts.delete(key);
  // Only the context this transcript stamped — a frame captured with the
  // video dialog's own transcript keeps its excerpt.
  let cleared = 0;
  for (const id of entry.attached) {
    const job = jobs.get(id);
    if (job && job.transcriptContext) {
      job.transcriptContext = null;
      cleared += 1;
    }
  }
  renderAll();
  // The Detach button just removed itself from under the keyboard — from the
  // detail pane or the rail list alike.
  els.detail.focus();
  // No announcement: the green edge and the file name leave the rows, and
  // a long caption filename in the status line was noise on top of that.
}

// ---------- Segment headings in the rail ----------
// With more than one segment in the batch, each opens with a heading that
// folds it open and shut. One segment is today's batch, with none.

const segmentHeads = new Map(); // segment key → its heading <li>
const collapsedSegments = new Set();

function segmentHead(key) {
  let li = segmentHeads.get(key);
  if (!li) {
    li = document.createElement("li");
    li.className = "rail-segment";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "rail-segment-toggle";
    const name = document.createElement("span");
    name.className = "rail-segment-name";
    // Read as one name: "Cronin_S4, 3 slides · 0 approved". Without the
    // separator a screen reader ran the two together, "Cronin_S43 slides".
    const separator = document.createElement("span");
    separator.className = "visually-hidden";
    separator.textContent = ", ";
    const line = document.createElement("span");
    line.className = "rail-segment-line";
    const meta = document.createElement("span");
    meta.className = "rail-segment-meta";
    // How much of the segment is approved, at a glance. The counts beside it
    // say the same in words, so the bar is hidden from screen readers.
    const bar = document.createElement("span");
    bar.className = "rail-segment-bar";
    bar.setAttribute("aria-hidden", "true");
    bar.append(document.createElement("span"));
    line.append(meta, bar);
    button.append(name, separator, line);
    button.addEventListener("click", () => {
      if (collapsedSegments.has(key)) collapsedSegments.delete(key);
      else collapsedSegments.add(key);
      renderRail();
    });
    li.append(button);
    segmentHeads.set(key, li);
  }
  return li;
}

function fillSegmentHead(head, members, collapsed) {
  const button = head.firstChild;
  const approved = members.filter((j) => j.state === "done" && j.approved).length;
  button.querySelector(".rail-segment-name").textContent = segmentLabel(members[0]);
  button.querySelector(".rail-segment-meta").textContent =
    `${members.length} slide${members.length === 1 ? "" : "s"} · ${approved} approved`;
  button.querySelector(".rail-segment-bar > span").style.width = `${Math.round((approved / members.length) * 100)}%`;
  button.setAttribute("aria-expanded", String(!collapsed));
}

/** Each segment's heading, its slides under it, folded or not, in rail order. */
function syncRailSegments(list) {
  // Taken first: folding a segment hides its rows, and with them the focus.
  const active = els.railList.contains(document.activeElement) ? document.activeElement : null;
  const multi = new Set(list.map(segmentKey)).size > 1;
  const wanted = [];
  const bySegment = new Map();
  for (const job of list) {
    const key = segmentKey(job);
    if (!bySegment.has(key)) bySegment.set(key, []);
    bySegment.get(key).push(job);
  }
  for (const [key, members] of bySegment) {
    const collapsed = multi && collapsedSegments.has(key);
    if (multi) {
      const head = segmentHead(key);
      fillSegmentHead(head, members, collapsed);
      wanted.push(head);
    }
    for (const job of members) {
      const li = job.railEl?.closest("li");
      if (!li) continue;
      li.hidden = collapsed;
      wanted.push(li);
    }
  }
  // Headings of segments no longer in the batch go.
  for (const [key, head] of segmentHeads) {
    if (!multi || !bySegment.has(key)) {
      head.remove();
      segmentHeads.delete(key);
      collapsedSegments.delete(key);
    }
  }
  const current = [...els.railList.children];
  // Moving a node takes focus out of it: put it back after.
  if (!(wanted.length === current.length && wanted.every((el, i) => el === current[i]))) {
    for (const el of wanted) els.railList.appendChild(el);
  }
  // Put focus back where it was if a move took it, or on the segment's
  // heading if its row has just been folded away.
  if (active && active.isConnected && (document.activeElement !== active || active.closest("li[hidden]"))) {
    // A row folded away cannot hold focus: its segment's heading takes it.
    let target = active;
    if (active.closest("li[hidden]")) {
      let li = active.closest("li");
      while (li && !li.classList.contains("rail-segment")) li = li.previousElementSibling;
      target = li ? li.querySelector("button") : null;
    }
    if (target) target.focus();
  }
}

function renderRail() {
  groupBySegment();
  jobs.forEach(renderRailRow);
  els.railEmpty.hidden = jobs.size > 0;
  renderTranscripts();

  const list = jobList();
  syncRailSegments(list);
  list.forEach((job, i) => {
    const li = job.railEl?.closest("li");
    if (!li) return;
    const up = li.querySelector(".js-move-up");
    const down = li.querySelector(".js-move-down");
    // A slide moves within its segment only: the slide above it is the one it
    // is described against.
    up.disabled = i === 0 || segmentKey(list[i - 1]) !== segmentKey(job);
    down.disabled = i === list.length - 1 || segmentKey(list[i + 1]) !== segmentKey(job);
    up.setAttribute("aria-label", `Move ${job.name} earlier (position ${i + 1} of ${list.length})`);
    down.setAttribute("aria-label", `Move ${job.name} later (position ${i + 1} of ${list.length})`);
  });
}

/** Land any in-progress edit before an action that re-renders or re-runs
    the slide. renderDetail's editMode guard exists to protect an edit from
    being clobbered mid-typing — but that same guard means any action taken
    while editing plays out invisibly, and a later save would overwrite the
    action's newer result with stale preview content. */
function commitPendingEdit() {
  if (editMode === "preview") commitEdit();
  else if (editMode === "source") commitSourceEdit();
}

function selectJob(jobId, options) {
  if (!jobs.has(jobId)) return;
  commitPendingEdit();
  selectedJobId = jobId;
  // A slide chosen in a folded segment opens it.
  collapsedSegments.delete(segmentKey(jobs.get(jobId)));
  renderRail();
  renderDetail();
  updateControls(); // Export's emphasis follows the open slide
  if (options && options.focusDetail) els.detail.focus();
}

function selectRelative(delta) {
  const list = jobList();
  if (list.length === 0) return;
  const idx = list.findIndex((j) => j.id === selectedJobId);
  const next = list[Math.min(list.length - 1, Math.max(0, (idx === -1 ? 0 : idx) + delta))];
  if (next) selectJob(next.id);
}

function selectNextUnapproved() {
  const next = jobList().find((j) => j.state === "done" && !j.approved);
  if (next) selectJob(next.id);
  else selectRelative(1);
}

// ---------- Folders ----------
// A folder of segments, one lecture or a whole module, comes in at once:
// picked with Add folder, or dragged onto the page. Its slides sort into
// segments by their names, and its transcripts pair by name, as single files
// always have. Anything else a folder holds (a .DS_Store, the recording
// itself) is passed over, and counted.

const fileFolders = new WeakMap(); // a dropped folder's File → its path in the folder

const folderNames = new WeakMap(); // a folder's File → its segment's folder name

/** The folder a file sits in, when it came from a folder; "" otherwise. */
function folderOfFile(file) {
  return folderNames.has(file) ? folderNames.get(file) : folderPathParts(file).join("/");
}

function folderPathParts(file) {
  const path = fileFolders.get(file) || file.webkitRelativePath || "";
  return path.split("/").filter(Boolean).slice(0, -1);
}

/**
 * Names each file's folder by its path below the folder brought in: "S2" and
 * "S3" in a module's folder, and "M1/Slides" and "M2/Slides" where two
 * folders share a name, so they stay two segments rather than one. A folder
 * of slides brought in by itself is named for itself.
 */
function nameFolders(files) {
  const paths = files.map(folderPathParts);
  const root = paths[0]?.[0];
  const shared = root != null && paths.every((p) => p[0] === root) && paths.some((p) => p.length > 1);
  const taken = new Set([...jobs.values()].filter((j) => j.folderName).map((j) => stemKey(j.folderName)));
  const clashes = (parts) => parts.length > 0 && taken.has(stemKey(parts.join("/")));
  let names = paths.map((p) => (shared && p.length > 1 ? p.slice(1) : p));
  // Named below the folder picked, a folder may take the name of one already
  // in the batch from an earlier pick ("Lecture 2/Slides", then "Lecture
  // 3/Slides", both "Slides") and the two would be one segment: then the
  // folder picked stays in the name.
  if (shared && paths.some((p, i) => p.length > 1 && clashes(names[i]))) names = paths;
  // Whatever still has an earlier pick's name — a folder of slides picked by
  // itself ("Slides" from two lectures), or the slides straight inside the
  // folder picked — is numbered, "Slides (2)": that folder only, not the
  // others brought in with it.
  const renamed = new Set(names.filter(clashes).map((n) => n[0]));
  if (renamed.size > 0) {
    let k = 2;
    const numbered = () => names.map((n) => (n.length > 0 && renamed.has(n[0]) ? [`${n[0]} (${k})`, ...n.slice(1)] : n));
    while (numbered().some(clashes)) k += 1;
    names = numbered();
  }
  files.forEach((file, i) => folderNames.set(file, names[i].join("/")));
}

/** A folder's images in the order they were shown: by segment, then time.
    Names are read as addFiles reads them, with the transcripts loaded. */
function sortFolderImages(files) {
  const stems = new Set(workspaceTranscripts.keys());
  const keys = new Map(
    files.map((file) => {
      const stamp = readingForStems(file.name, stems) || timestampFromName(file.name);
      return [
        file,
        {
          segment: stamp ? stamp.prefix : folderOfFile(file),
          seconds: stamp ? stamp.seconds : Infinity,
          position: stamp && Number.isInteger(stamp.position) ? stamp.position : Infinity,
        },
      ];
    })
  );
  return files.sort((a, b) => compareFolderKeys(keys.get(a), keys.get(b)) || compareNatural(a.name, b.name));
}

function compareFolderKeys(ka, kb) {
  return (
    compareNatural(ka.segment, kb.segment) ||
    (ka.seconds === kb.seconds ? 0 : ka.seconds < kb.seconds ? -1 : 1) ||
    (ka.position === kb.position ? 0 : ka.position < kb.position ? -1 : 1)
  );
}

/** Files a Mac leaves in a folder: "._Slide1.png" beside each file, and a
    __MACOSX folder in one that went through a zip. Named like images, they
    are not, and each became a slide that could not be read. */
function isSystemFile(file) {
  const path = fileFolders.get(file) || file.webkitRelativePath || file.name;
  return file.name.startsWith(".") || /(^|\/)__MACOSX\//.test(path);
}

async function addFolderFiles(fileList) {
  const all = Array.from(fileList).filter((f) => !isSystemFile(f));
  const usable = all.filter((f) => ACCEPTED_TYPES.includes(f.type) || isTranscriptFile(f));
  const passed = all.length - usable.length;
  nameFolders(usable);
  if (usable.length === 0) {
    setError("That folder has no slide images or transcripts in it.");
    return;
  }
  // Transcripts first, so the names are read as addFiles will read them, with
  // the folder's transcripts loaded: the sort and the segments agree. A
  // transcript that will not read is said after the images are in: adding
  // them clears the error line first.
  const transcripts = usable.filter(isTranscriptFile);
  const images = usable.filter((f) => !isTranscriptFile(f));
  const transcriptFailures = [];
  for (const file of transcripts) {
    const note = await registerWorkspaceTranscript(file);
    if (typeof note === "string") transcriptFailures.push(note);
  }
  if (images.length > 0) await addFiles(sortFolderImages(images));
  else renderAll();
  if (transcriptFailures.length > 0) {
    const shown = els.errorMessage.hidden ? "" : els.errorMessage.textContent;
    setError([shown, ...transcriptFailures].filter(Boolean).join(" "));
  }
  if (passed > 0) {
    setStatus(
      `${passed} file${passed === 1 ? "" : "s"} in the folder ${passed === 1 ? "is" : "are"} not ` +
        `a slide image or a transcript, so ${passed === 1 ? "it was" : "they were"} left out.`
    );
  }
}

/** Every file under dropped folders (and dropped files beside them). */
async function filesFromEntries(entries) {
  const files = [];
  const walk = async (entry) => {
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject)).catch(() => null);
      if (file) {
        fileFolders.set(file, entry.fullPath);
        files.push(file);
      }
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      // A batch at a time (100 in Chrome), until an empty one.
      for (;;) {
        const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject)).catch(() => []);
        if (batch.length === 0) break;
        for (const child of batch) await walk(child);
      }
    }
  };
  for (const entry of entries) await walk(entry);
  return files;
}

/**
 * @param meta extra fields merged onto every job created from this call —
 *   how a captured video frame carries its timestamp in. Applied at job
 *   creation so it survives the Object.assign of the prepared image below.
 */
async function addFiles(fileList, meta) {
  setError("");
  const all = Array.from(fileList);
  if (all.length === 0) return;

  // Transcripts are peeled off before anything image-shaped happens: they
  // are not slides, and only images go through the checks below.
  const files = all.filter((f) => !isTranscriptFile(f));
  const transcriptNotes = [];
  for (const f of all.filter(isTranscriptFile)) {
    transcriptNotes.push(await registerWorkspaceTranscript(f));
  }
  // Nothing is announced about a transcript that loaded: it shows in the
  // rail — on the slides it reached, or under Unmatched transcripts — and a
  // status line saying the same thing just sat at the top of the page until
  // something else happened. A file that would not parse is the exception:
  // nothing else shows it, so it goes on the error line.
  const transcriptFailures = transcriptNotes.filter((n) => typeof n === "string");

  if (files.length === 0) {
    renderAll();
    if (transcriptFailures.length > 0) setError(transcriptFailures.join(" "));
    return;
  }

  const messages = [];

  for (const file of files) {
    if (!ACCEPTED_TYPES.includes(file.type)) {
      messages.push(`Skipped "${file.name}": unsupported type "${file.type || "unknown"}".`);
      continue;
    }
    if (file.size > MAX_SOURCE_BYTES) {
      messages.push(
        `Skipped "${file.name}": ${(file.size / (1024 * 1024)).toFixed(0)} MB is too large to decode in the browser (50 MB ceiling).`
      );
      continue;
    }

    const job = {
      id: makeJobId(),
      name: file.name,
      state: "pending",
      attempt: 0,
      error: null,
      resultHtml: "",
      resultText: "",
      approved: false,
      edited: false,
      authored: false,
      priorState: null,
      history: [],
      durationMs: null,
      usedModel: null,
      usage: null,
      costUsd: null,
      costMeasured: false,
      railEl: null,
      videoName: null,
      captureSeconds: null,
      // Where the video team's exporter says this slide sits in its video —
      // "…_0001_00-00-01" or "…_00-00-01-03". Null for anything else. Only
      // ever used to offer a sort; it never moves a slide by itself.
      slidePosition: null,
      textOnly: false,
      transcriptContext: null,
      // The folder it came from, for a folder brought in whole: the segment
      // of a slide whose name carries no timestamp. See segmentKey.
      folderName: folderOfFile(file) || null,
      ...meta,
    };

    // An upload named on the capture convention — <stem>_HH-MM-SS.<ext> — or
    // on either of the video team's exporter conventions carries its own
    // timestamp, and pairs with a workspace transcript of that stem. Only
    // when no meta supplied one: a dialog capture already knows its
    // timestamp and its transcript, and they are authoritative.
    if (!Number.isFinite(job.captureSeconds)) {
      // A loaded transcript gets the first say in where the name splits —
      // see nameReadings — and the name's own best guess is the fallback.
      const stamp =
        readingForStems(file.name, new Set(workspaceTranscripts.keys())) || timestampFromName(file.name);
      if (stamp) {
        job.captureSeconds = stamp.seconds;
        job.videoName = normalizeStem(stamp.prefix);
        job.slidePosition = stamp.position;
        const transcript = workspaceTranscripts.get(stemKey(job.videoName));
        if (transcript && !job.transcriptContext) {
          job.transcriptContext = excerptFromCues(transcript.cues, stamp.seconds);
          if (job.transcriptContext) transcript.attached.add(job.id);
        }
      }
    }
    jobs.set(job.id, job);

    try {
      const prepared = await prepareImageForUpload(file);
      Object.assign(job, prepared, { previewDataUrl: prepared.dataUrl });
      createRailRow(job);
    } catch (err) {
      // The file itself couldn't be decoded (corrupt/unsupported) — this is
      // permanent, not something retrying the API call would fix, so it gets
      // its own terminal state and is excluded from the runnable batch.
      job.state = "invalid";
      job.error = err.message || String(err);
      job.previewDataUrl =
        "data:image/svg+xml;utf8," +
        encodeURIComponent(
          '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>'
        );
      createRailRow(job);
    }

    if (!selectedJobId) selectedJobId = job.id;
  }

  messages.push(...transcriptFailures);
  if (messages.length > 0) setError(messages.join(" "));

  maybeNameBatch();
  renderAll();
}

/** Default the batch name to whatever the filenames have in common. */
function maybeNameBatch() {
  if (els.batchName.dataset.userNamed === "1") return;
  const names = jobList().map((j) => j.name);
  if (names.length === 0) return;
  let prefix = names[0].replace(/\.[^.]+$/, "");
  for (const name of names.slice(1)) {
    const bare = name.replace(/\.[^.]+$/, "");
    let i = 0;
    while (i < prefix.length && i < bare.length && prefix[i] === bare[i]) i += 1;
    prefix = prefix.slice(0, i);
  }
  prefix = prefix.replace(/[-_\s]+$/, "").trim();
  els.batchName.value = prefix.length >= 3 ? prefix : "Untitled batch";
}

els.batchName.addEventListener("input", () => {
  els.batchName.dataset.userNamed = "1";
  markDirty();
});

/** Clear every slide to start over — the batch-wide sibling of removeJob.
    As destructive as a reload, so it always confirms first; the message
    is sharper when descriptions (i.e. money and review time) are at stake. */
function newBatch() {
  if (jobs.size === 0 || batchRunning) return;
  const described = jobList().some((j) => j.state === "done");
  // Three wordings, because the old one said "unless you've saved or
  // exported them" without knowing whether anything had in fact been saved —
  // which reads as boilerplate and gets clicked through. isBatchSaved knows.
  const message = isBatchSaved()
    ? `Start a new batch? "${els.batchName.value.trim() || "This batch"}" is saved, so you can reopen it from Projects.`
    : described
      ? "Start a new batch? These slides and their descriptions have NOT been saved as a project — Save first if you want them back."
      : `Start a new batch? This clears the ${jobs.size} queued slide${jobs.size === 1 ? "" : "s"}.`;
  const ok = window.confirm(message);
  if (!ok) return;
  cancelDiscussion(); // going ahead: a reply for a slide about to be gone
  leaveFolderLecture();
  jobs.clear();
  // The next batch is a different lecture until proven otherwise — a stale
  // transcript left here would silently stamp last week's speech onto any
  // name-matching upload.
  workspaceTranscripts.clear();
  els.railList.replaceChildren();
  selectedJobId = null;
  editMode = null;
  currentProjectId = null;
  els.batchName.value = "Untitled batch";
  delete els.batchName.dataset.userNamed;
  // Whatever was saved belonged to the batch just cleared. Leaving it would
  // let the next batch inherit a "Saved" it never earned, if it happened to
  // match — unlikely, but the point of this control is to be trustworthy.
  savedSignature = null;
  setError("");
  renderAll();
  // The New batch button itself just hid (no slides left) — without a new
  // focus target a keyboard user is dumped at the top of the document.
  els.railFileInput.focus();
  setStatus("Batch cleared — drop the next lecture's slides in.");
}

function removeJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) return;
  if (job.state === "describing") return; // don't remove mid-flight
  cancelDiscussion(jobId);
  // Removing the slide being edited discards the edit with it — otherwise
  // editMode stays set and blocks renderDetail from ever updating again.
  if (jobId === selectedJobId) editMode = null;
  const list = jobList();
  const idx = list.findIndex((j) => j.id === jobId);
  job.railEl?.closest("li")?.remove();
  jobs.delete(jobId);
  if (selectedJobId === jobId) {
    const remaining = jobList();
    selectedJobId = remaining.length ? (remaining[Math.min(idx, remaining.length - 1)].id) : null;
  }
  renderAll();
  setStatus(
    `${job.name} removed — ${jobs.size} slide${jobs.size === 1 ? "" : "s"} left.`
  );
}

/** Describe (or re-describe) exactly this one slide — never pulls in any
 *  other queued job the way handing it to runBatch()'s runnableJobs() would. */
async function describeSingleJob(jobId, mode) {
  const job = jobs.get(jobId);
  if (!job || batchRunning) return;
  const apiKey = els.apiKey.value.trim();
  if (!apiKey) {
    setError(NO_KEY_ERROR);
    openSettings();
    return;
  }
  const model = els.model.value.trim() || "claude-sonnet-5";
  const verbosity = currentVerbosity();

  // "ocr" marks the slide text-only from here on (describeOne reads the flag,
  // so retries and model redos stay OCR); "describe" clears it; undefined —
  // the error pane's Retry — keeps whichever mode the slide already had.
  if (mode === "ocr") job.textOnly = true;
  else if (mode === "describe") job.textOnly = false;

  setError("");
  job.attempt = 0;
  job.error = null;
  batchRunning = true;
  runScope = "single";
  // Stale from a previous batch's Stop — only runBatch resets it, so without
  // this, describeOne would instantly re-cancel the slide instead of running.
  cancelRequested = false;
  renderAll();

  await describeOne(job, { apiKey, model, verbosity });

  batchRunning = false;
  runScope = null;
  renderAll();
}

// ---------- Header, controls, status ----------

function counts() {
  const c = { pending: 0, describing: 0, done: 0, error: 0, canceled: 0, invalid: 0, approved: 0 };
  jobs.forEach((j) => {
    c[j.state] = (c[j.state] || 0) + 1;
    if (j.state === "done" && j.approved) c.approved += 1;
  });
  return c;
}

function runnableJobs() {
  // base64 is set once prepareImageForUpload resolves — a job still mid-decode
  // is in the Map (holding its batch slot) but has nothing to send yet, and
  // including it would fire a request with an undefined image payload.
  return jobList().filter(
    (j) =>
      (j.state === "pending" || j.state === "error" || j.state === "canceled") && j.base64
  );
}

function updateControls() {
  const c = counts();
  const hasApiKey = !!els.apiKey.value.trim();
  const runnable = runnableJobs();

  // Header — batch summary
  if (jobs.size === 0) {
    els.batchSummary.textContent = "No slides yet";
  } else {
    const parts = [`${jobs.size} slide${jobs.size === 1 ? "" : "s"}`];
    if (batchRunning && runScope === "batch") {
      parts.push(`${c.done} described`, `${c.describing} in progress`, `${c.pending} queued`);
    } else {
      parts.push(`${c.done} described`);
      if (c.approved) parts.push(`${c.approved} approved`);
      if (c.error) parts.push(`${c.error} need a retry`);
      // "ready", matching the rail's wording — nothing is queued behind a
      // batch unless a batch is actually running.
      if (c.pending) parts.push(`${c.pending} ready`);
    }
    els.batchSummary.textContent = parts.join(" · ");
  }

  // Header — settings cog. It no longer has room to spell its state out, so
  // the words move to the accessible name and the tooltip and the alert
  // treatment carries it visually.
  const modelName = MODEL_SHORT_NAMES[els.model.value] || els.model.value;
  const settingsLabel = hasApiKey
    ? `Settings — key set · ${modelName} · ${currentVerbosity().label}`
    : "No API key yet — open settings";
  els.settingsChip.setAttribute("aria-label", settingsLabel);
  els.settingsChip.title = settingsLabel;
  els.settingsChip.classList.toggle("btn-alert", !hasApiKey);
  els.settingsChipBadge.hidden = hasApiKey;

  // Settings — cost. An estimate until something has actually been billed,
  // and the measured total after that. Off-screen until the dialog is open,
  // but still recomputed here so it is correct the moment it appears and
  // moves live as the model and verbosity change.
  const perSlide = estimateAverageSlideCostUsd(els.model.value, currentVerbosity());
  const notYetDescribed = jobList().filter((j) => j.state !== "done").length;
  if (spend.requests > 0) {
    // Real money, so the wording changes with it: this is no longer an
    // estimate and must not keep the word. The ">" covers the case where a
    // request came back on a model with no rate configured — the total is
    // then a floor, not a figure.
    els.costChipLabel.textContent = "Billed this session";
    els.costChipValue.textContent = `${spend.measured ? "" : "> "}${formatUsd(spend.usd, 4)}`;
    const detail = [
      `${spend.requests} request${spend.requests === 1 ? "" : "s"} · ` +
        `${formatTokens(spend.inputTokens)} input, ${formatTokens(spend.outputTokens)} output tokens.`,
      cacheSummaryLine(),
    ];
    if (perSlide != null && notYetDescribed > 0) {
      detail.push(
        `${notYetDescribed} slide${notYetDescribed === 1 ? "" : "s"} not yet described — ` +
          `roughly ${formatUsd(perSlide * notYetDescribed, 3)} more at these settings.`
      );
    }
    els.costDetail.textContent = detail.join(" ");
    els.costDetail.hidden = false;
    setCostHint(COST_HINT.billed);
  } else if (perSlide == null) {
    // The label has to be reset too — otherwise an unpriced model inherits
    // whatever the last priced one wrote, e.g. "Est. this batch —".
    els.costChipLabel.textContent = "Est. per slide";
    els.costChipValue.textContent = "—";
    els.costDetail.hidden = true;
    setCostHint(COST_HINT.estimate);
  } else if (jobs.size === 0) {
    els.costChipLabel.textContent = "Est. per slide";
    els.costChipValue.textContent = formatUsd(perSlide);
    els.costDetail.hidden = true;
    setCostHint(COST_HINT.estimate);
  } else {
    els.costChipLabel.textContent = "Est. this batch";
    els.costChipValue.textContent = `≈ ${formatUsd(perSlide * jobs.size, 3)}`;
    els.costDetail.hidden = true;
    setCostHint(COST_HINT.estimate);
  }

  // Header — export
  els.exportBtn.disabled = c.approved === 0;
  // One red button on screen at a time: while the open slide waits to be
  // approved, Approve is the one, and Export steps back to a plain button.
  const open = selectedJob();
  const awaiting = !!open && open.state === "done" && !!open.resultHtml && !open.approved;
  els.exportBtn.classList.toggle("btn-primary", !awaiting);
  els.exportBtn.classList.toggle("btn-secondary", awaiting);
  // Export all when the approved slides span segments: that is when the zip
  // has a folder for each.
  const segmentsNow = new Set(jobList().filter((j) => j.state === "done" && j.approved).map(segmentKey)).size;
  els.exportBtnLabel.textContent =
    c.approved === 0
      ? "Export as .zip"
      : segmentsNow > 1
        ? `Export all ${c.approved} approved as .zip`
        : `Export ${c.approved} approved as .zip`;
  els.learnerBtn.disabled = c.approved === 0;

  // Rail — the offer to sort by slide position
  renderSortOffer();

  // Rail — head
  // New batch lives in the ⋯ menu, which only appears with a batch to clear.
  els.railMoreBtn.hidden = jobs.size === 0;
  if (els.railMoreBtn.hidden) {
    els.railMoreMenu.hidden = true;
    els.railMoreBtn.setAttribute("aria-expanded", "false");
  }
  els.newBatchBtn.disabled = batchRunning;
  els.railCount.textContent = jobs.size > 0 ? String(jobs.size) : "";
  // Save sits beside it and appears on the same condition. It stays enabled
  // once saved and says so instead of going disabled: a disabled control
  // reads as broken, and saving again after a save is harmless.
  els.railSaveBtn.hidden = jobs.size === 0;
  els.railSaveBtn.disabled = batchRunning;
  const saved = isBatchSaved();
  els.railSaveBtn.textContent = saved ? "Saved" : "Save";
  els.railSaveBtn.classList.toggle("is-saved", saved);
  const batchLabel = els.batchName.value.trim() || "this batch";
  if (folderLecture) {
    // Open from the shared folder: Save means the folder, and a lecture
    // someone else has saved over is not "Saved" whatever the signature says.
    const inFolder = folderLecture.savedSignature === batchSignature() && !folderLecture.conflict;
    els.railSaveBtn.textContent = inFolder ? "Saved" : "Save";
    els.railSaveBtn.classList.toggle("is-saved", inFolder);
    els.railSaveBtn.title = folderLecture.conflict
      ? "Not saving to the shared folder: someone else saved this lecture after you opened it"
      : inFolder
        ? "Saved to the shared folder. It saves there as you work."
        : "Save this lecture to the shared folder";
    els.railSaveBtn.setAttribute(
      "aria-label",
      inFolder ? `Save — ${batchLabel} is saved to the shared folder` : `Save ${batchLabel} to the shared folder`
    );
  } else {
    els.railSaveBtn.title = saved
      ? "This batch is saved. Saving again updates it."
      : "Save this batch as a project before you clear it";
    els.railSaveBtn.setAttribute(
      "aria-label",
      saved ? `Save project — ${batchLabel} is already saved` : `Save ${batchLabel} as a project`
    );
  }

  // Rail — describe card
  els.describeCard.hidden = jobs.size === 0 || batchRunning;
  els.describeBtn.disabled = batchRunning || !hasApiKey || runnable.length === 0;
  if (!els.describeCard.hidden) {
    const stillDecoding = jobList().some((j) => j.state === "pending" && !j.base64);
    if (runnable.length > 0) {
      els.describeCardTitle.textContent = hasApiKey
        ? `${runnable.length} slide${runnable.length === 1 ? "" : "s"} ready to describe.`
        : "Add your API key to start.";
      els.describeCardBody.textContent = hasApiKey
        ? "Three at a time, retrying quietly. You can review the finished ones while the rest run."
        : "The key lives in your browser only — open settings from the header.";
      els.describeBtn.textContent = `Describe ${runnable.length === jobs.size ? "all" : runnable.length}`;
    } else if (stillDecoding) {
      // Just-dropped files aren't runnable until their images decode — the
      // all-described branch below would briefly claim "All 0 described."
      els.describeCardTitle.textContent = "Getting slides ready…";
      els.describeCardBody.textContent = "Reading the images in your browser now.";
      els.describeBtn.textContent = "Describe all";
      els.describeBtn.disabled = true;
    } else {
      els.describeCardTitle.textContent = c.invalid
        ? `All ${c.done} readable slides described.`
        : `All ${c.done} described.`;
      els.describeCardBody.textContent = `${c.approved} approved, ${
        c.done - c.approved
      } waiting on you. Approving is what puts a slide in the export.`;
      els.describeBtn.textContent = "Review next unapproved";
      els.describeBtn.disabled = c.done - c.approved === 0;
    }
  }

  // Empty state vs detail
  const hasSelection = !!selectedJob();
  els.emptyState.hidden = jobs.size > 0;
  els.detailPane.hidden = !hasSelection;
}

function updateOverallStatus() {
  if (jobs.size === 0) {
    if (!batchRunning) setStatus("");
    return;
  }
  const c = counts();

  if (batchRunning && runScope === "batch") {
    setStatus(
      `Describing… ${c.done} done, ${c.describing} in progress, ` +
        `${c.pending} queued${c.error ? `, ${c.error} failed` : ""}.`
    );
  } else if (batchRunning) {
    setStatus("Describing one slide…");
  } else if (c.done > 0 || c.error > 0 || c.invalid > 0) {
    const parts = [`${c.done} of ${jobs.size} described`];
    if (c.approved) parts.push(`${c.approved} approved`);
    if (c.error) parts.push(`${c.error} failed`);
    if (c.canceled) parts.push(`${c.canceled} canceled`);
    if (c.invalid) parts.push(`${c.invalid} couldn't be loaded`);
    setStatus(parts.join(", ") + ".");
  }
}

function renderAll() {
  renderRail();
  renderDetail();
  updateControls();
  updateOverallStatus();
  markDirty();
}

/**
 * What else one slide's change shows on: the slides after it in its segment,
 * whose "Check: the visual before it changed" reads it, and the segment's
 * heading, which counts its approvals. Its own row is the caller's.
 */
function renderDependents(job) {
  const list = jobList();
  const at = list.indexOf(job);
  if (at === -1) return;
  const key = segmentKey(job);
  let detail = false;
  for (let i = at + 1; i < list.length; i += 1) {
    if (segmentKey(list[i]) !== key) continue;
    renderRailRow(list[i]);
    if (list[i].id === selectedJobId) detail = true;
  }
  const head = segmentHeads.get(key);
  if (head) fillSegmentHead(head, list.filter((j) => segmentKey(j) === key), collapsedSegments.has(key));
  if (detail) renderDetail();
}

/** Called whenever one job's state changes. */
function renderJobState(job) {
  renderRailRow(job);
  renderDependents(job);
  if (job.id === selectedJobId) renderDetail();
  updateControls();
  updateOverallStatus();
  markDirty();
}

// ---------- Detail pane ----------

function renderDetail() {
  const job = selectedJob();
  if (!job) {
    els.detailPane.replaceChildren();
    els.detailPane.hidden = true;
    return;
  }
  if (editMode) return; // never clobber an in-progress edit

  const list = jobList();
  const idx = list.findIndex((j) => j.id === job.id);
  const frag = els.detailTemplate.content.cloneNode(true);
  const q = (sel) => frag.querySelector(sel);

  // With several segments, where it sits in its own: that is what review
  // goes through, and the whole batch's count says little.
  const segment = list.filter((j) => segmentKey(j) === segmentKey(job));
  q(".js-kicker").textContent =
    segment.length < list.length
      ? `Slide ${segment.indexOf(job) + 1} of ${segment.length} in ${segmentLabel(job)}`
      : `Slide ${idx + 1} of ${list.length}`;
  // The file name once, as the rail shows it: the segment's shared part
  // quiet, this slide's own part plain.
  renderRailName(job, q(".js-pane-name"));
  const prevBtn = q(".js-prev");
  const nextBtn = q(".js-next");
  prevBtn.disabled = idx <= 0;
  nextBtn.disabled = idx >= list.length - 1;
  prevBtn.addEventListener("click", () => selectRelative(-1));
  nextBtn.addEventListener("click", () => selectRelative(1));

  const img = q(".js-slide-img");
  img.src = job.previewDataUrl;
  img.alt = "";

  const metaBits = [];
  // Number.isFinite, not truthiness — a frame captured at 0:00 has a real
  // timestamp of 0. Pushed into metaBits rather than appended to the element:
  // the line below overwrites its textContent wholesale.
  if (Number.isFinite(job.captureSeconds)) {
    metaBits.push(`Captured at ${formatClock(job.captureSeconds)}`);
  }
  const transcriptSource = job.transcriptContext ? transcriptFor(job) : null;
  if (job.transcriptContext) {
    metaBits.push(transcriptSource ? `Transcript ${transcriptSource.name}` : "Transcript context attached");
  } else {
    // The silent case, said out loud. A slide the transcript should have
    // covered but did not was indistinguishable here from a slide with no
    // transcript at all — and it is the one that comes back weaker, because
    // it was described without the lecturer's own terminology.
    const gap = transcriptGapFor(job);
    if (gap) {
      const through = formatClock(transcriptRunsThrough(gap));
      metaBits.push(
        Number.isFinite(job.captureSeconds)
          ? `No captions near ${formatClock(job.captureSeconds)} — ${gap.name} runs through ${through}`
          : `No captions for this slide — ${gap.name} runs through ${through}`
      );
    }
  }
  // How the image was prepared for sending says nothing true of a slide that
  // was never sent: its size alone.
  const unsent = job.state === "done" && (job.authored || job.sameAsPrevious);
  if (unsent && job.width) {
    metaBits.push(`${job.width}×${job.height}`);
  } else if (job.resized) {
    metaBits.push(
      `Resized ${job.originalWidth}×${job.originalHeight} → ${job.width}×${job.height} before upload`
    );
  } else if (job.recompressed) {
    metaBits.push(`Re-encoded as JPEG before upload — the original was over the API's 5 MB image limit`);
  } else if (job.width) {
    metaBits.push(`${job.width}×${job.height}, sent unmodified`);
  }
  // Where the model name and the request time would go, on a slide that never
  // made a request. Saying so here rather than beside the word count keeps it
  // next to the other facts about what was sent.
  if (job.usedModel) metaBits.push(MODEL_SHORT_NAMES[job.usedModel] || job.usedModel);
  else if (job.authored) metaBits.push("Not sent to Claude");
  else if (job.sameAsPrevious && job.state === "done") metaBits.push("Not sent: the same image as the visual before it");
  if (job.durationMs) metaBits.push(`${(job.durationMs / 1000).toFixed(1)}s`);
  // The billed cost of the request that wrote this description — a measured
  // number, not the model picker's estimate. The token counts sit in the
  // accessible name rather than the line itself, which is already long.
  if (Number.isFinite(job.costUsd)) {
    const cost = document.createElement("span");
    cost.textContent = formatUsd(job.costUsd);
    cost.title = describeUsage(job.usage);
    cost.setAttribute("aria-label", `Cost ${formatUsd(job.costUsd)} — ${describeUsage(job.usage)}`);
    metaBits.push(cost);
  }
  // metaBits is a mix of strings and (for the cost) an element, so it is
  // joined by hand rather than with Array.join, which would stringify the
  // element to "[object HTMLSpanElement]".
  const metaEl = q(".js-slide-meta");
  metaEl.replaceChildren();
  metaBits.forEach((bit, i) => {
    if (i > 0) metaEl.append(" · ");
    metaEl.append(bit);
  });
  // Detaching lives with the slide, since that is where the transcript now
  // shows. It detaches the FILE — every slide it reached — and says so.
  if (transcriptSource) {
    const reached = [...transcriptSource.attached].filter(
      (id) => jobs.has(id) && jobs.get(id).transcriptContext
    ).length;
    const detach = document.createElement("button");
    detach.type = "button";
    detach.className = "btn btn-small btn-ghost js-detach-transcript";
    detach.textContent = reached > 1 ? `Detach from ${reached} slides` : "Detach transcript";
    detach.setAttribute(
      "aria-label",
      `Detach transcript ${transcriptSource.name} from ${reached} slide${reached === 1 ? "" : "s"}`
    );
    detach.addEventListener("click", () => detachTranscript(transcriptSource));
    q(".js-slide-meta").append(" · ", detach);
  }

  const described = job.state === "done" && job.resultHtml;

  if (described) {
    // Refine actions
    const refine = q(".js-refine");
    refine.hidden = false;
    // A description a person wrote has nothing for the refine buttons to work
    // from: describeOne sends the image and the revision instruction, never
    // the current text, so "Shorter" would discard the writing and start over.
    // Offer that as the one thing it actually is instead.
    if (job.authored) {
      q(".js-refine-title").textContent = "Rather have Claude try?";
      q(".js-refine-actions").hidden = true;
      q(".js-refine-authored").hidden = false;
      q(".js-refine-instead").addEventListener("click", () => refineJob(job.id, null));
    }
    q(".js-refine-detail").addEventListener("click", () => refineJob(job.id, "more"));
    q(".js-refine-short").addEventListener("click", () => refineJob(job.id, "less"));
    // A transcription is as long as what is printed: its rules forbid
    // merging or summarising, and Shorter would ask for exactly that.
    q(".js-refine-short").hidden = !!job.textOnly;
    q(".js-refine-textonly").addEventListener("click", () => refineJob(job.id, "textOnly"));
    const strongerBtn = q(".js-refine-model");
    const stronger = strongerModel(job.usedModel || els.model.value);
    if (stronger) {
      strongerBtn.textContent = `Redo with ${MODEL_SHORT_NAMES[stronger]}`;
      strongerBtn.addEventListener("click", () => refineJob(job.id, null, stronger));
    } else {
      strongerBtn.hidden = true;
    }

    // Description
    q(".js-desc-head").hidden = false;
    q(".js-desc-actions").hidden = false;
    const tag = q(".js-tag");
    // "Needs your review" is for the model's work. You don't review your own
    // writing — you approve it when you're happy with it.
    tag.textContent = job.approved
      ? "Approved"
      : job.authored
        ? "Not approved yet"
        : "Needs your review";
    // js-tag stays in the list: assigning className wholesale used to drop it,
    // leaving the live pane with a tag no `.js-` lookup could find again.
    tag.className = `tag js-tag ${job.approved ? "tag-approved" : "tag-review"}`;

    const words = job.resultText.trim().split(/\s+/).filter(Boolean).length;
    const features = [];
    if (/<math/i.test(job.resultHtml)) features.push("MathML");
    const figures = (job.resultHtml.match(/<figure/gi) || []).length;
    if (figures) features.push(`${figures} figure${figures === 1 ? "" : "s"}`);
    const tables = (job.resultHtml.match(/<table/gi) || []).length;
    if (tables) features.push(`${tables} table${tables === 1 ? "" : "s"}`);
    // "written by you" subsumes "edited by you" — a hand-written description
    // that was then edited is still entirely a person's, and saying both
    // would read as though the model had a hand in it.
    if (job.authored) features.push("written by you");
    else if (job.edited) features.push("edited by you");
    if (job.contextFrom && job.contextFrom.html != null) features.push("written with the visual before it in view");
    q(".js-desc-meta").textContent = [`${words} words`, ...features].join(" · ");

    // Checked live on every render (so an edit that fixes the math clears
    // it) and combined with the parse-time flag, which sees damage the
    // parsed tree no longer shows.
    const arityProblems = mathmlProblems(job.resultHtml);
    const mathWarn = q(".js-math-warning");
    if (job.truncated || job.mathWarning || arityProblems.length > 0) {
      mathWarn.hidden = false;
      const detail = arityProblems.length > 0 ? ` (${[...new Set(arityProblems)].slice(0, 3).join(", ")})` : "";
      // Truncation is the root cause when both are set: a description that
      // stops mid-equation is malformed because it is unfinished.
      mathWarn.textContent = job.truncated
        ? "This description was cut off — the model hit its output limit before it finished, so the last part of the visual is left undescribed. " +
          "Try Shorter, a lower verbosity, or Redo with a stronger model."
        : (job.mathWarning || "This description's equation markup is malformed and will render scrambled.") +
          detail +
          " Try Redo with a stronger model, or re-describe this slide.";
    }

    // The slide before this one has changed since this was written with it in
    // view: what this says changed, or that it is the same, may no longer be so.
    const previous = previousStatus(job);
    if (previous) {
      q(".js-context-warning").hidden = false;
      q(".js-context-text").textContent =
        previous === "missing"
          ? "This description was written without the visual before this one, which had not been described yet. It has been since: describe this one again to describe it alongside the visual before it."
          : "The visual before this one has changed since this description was written with it in view. Check that it still fits, or describe it again.";
      q(".js-context-redo").addEventListener("click", () => refineJob(job.id, null));
      q(".js-context-keep").addEventListener("click", () => keepDescription(job.id));
    }

    const desc = q(".js-desc");
    desc.hidden = false;
    const preview = q(".js-preview");
    preview.innerHTML = job.resultHtml;
    preview.setAttribute("aria-label", `Description of ${job.name}`);

    // A proposed revision's changes, shown in place until used or hidden.
    const proposal = showingProposal && showingProposal.jobId === job.id
      ? job.discussion?.[showingProposal.index]?.revision
      : null;
    if (proposal && proposal.html !== job.resultHtml) {
      const n = revisionNumber(job, showingProposal.index);
      const marked = showingProposal.mode === "compare" ? diffHtml(job.resultHtml, proposal.html) : null;
      preview.innerHTML = marked ?? proposal.html;
      preview.setAttribute(
        "aria-label",
        marked ? `Changes revision ${n} would make to the description of ${job.name}` : `Revision ${n} of the description of ${job.name}, not yet used`
      );
      q(".js-proposal-banner").hidden = false;
      q(".js-proposal-text").textContent =
        showingProposal.mode !== "compare"
          ? `Previewing revision ${n}: this is how the description would read. Nothing has changed yet.`
          : marked
            ? `Comparing revision ${n} with the description: struck through comes out, underlined goes in. Nothing has changed yet.`
            : `Revision ${n}, shown whole: its changes can't be marked inside equations. Nothing has changed yet.`;
      const other = q(".js-proposal-switch");
      other.hidden = false;
      other.textContent = showingProposal.mode === "compare" ? "Preview" : "Compare";
      other.addEventListener("click", () => {
        showingProposal = { ...showingProposal, mode: showingProposal.mode === "compare" ? "preview" : "compare" };
        renderDetail();
        setStatus(showingProposal.mode === "compare" ? `Comparing revision ${n} with the description.` : `Previewing revision ${n}.`);
      });
      q(".js-proposal-use").hidden = false;
      q(".js-proposal-use").disabled = batchRunning;
      q(".js-proposal-use").addEventListener("click", () => useRevision(job.id, showingProposal.index));

      q(".js-proposal-hide").addEventListener("click", () => {
        showingProposal = null;
        renderDetail();
        setStatus("Back to the description.");
      });
    }

    const discussBtn = q(".js-discuss-toggle");
    discussBtn.setAttribute("aria-pressed", String(discussOpen));
    discussBtn.disabled = !job.base64;
    discussBtn.addEventListener("click", () => {
      commitPendingEdit(); // or the redraw is blocked and nothing happens
      discussOpen = !discussOpen;
      showingProposal = null;
      renderDetail();
      els.detailPane.querySelector(discussOpen ? ".js-discuss-input" : ".js-discuss-toggle")?.focus();
    });
    if (discussOpen && job.base64) {
      renderDiscussion(job, frag);
      q(".split").classList.add("discussing");
      q(".js-refine").hidden = true;
    }

    const editBtn = q(".js-edit");
    editBtn.addEventListener("click", () => {
      // Never edit the marked-up comparison: back to the description first.
      if (showingProposal) {
        showingProposal = null;
        renderDetail();
      }
      toggleEdit(job.id);
    });

    // Formatting toolbar (visible only while editing). mousedown is
    // prevented so clicking a tool never steals the selection from the
    // editable preview — the command needs that selection to apply.
    const toolbar = q(".js-edit-toolbar");
    toolbar.addEventListener("mousedown", (e) => e.preventDefault());
    // Tab indents a list item and Shift+Tab outdents it, as in any editor —
    // only where that can be done, so Tab still leaves the editor everywhere
    // else (and from a first item, or a top-level one).
    q(".js-preview").addEventListener("keydown", (e) => {
      if (e.key !== "Tab" || editMode !== "preview" || e.altKey || e.ctrlKey || e.metaKey) return;
      const preview = e.currentTarget;
      if (selectedListItems(preview).length === 0) return;
      if (e.shiftKey ? outdentListItems(preview) : indentListItems(preview)) e.preventDefault();
    });
    toolbar.addEventListener("click", (e) => {
      const tool = e.target.closest("[data-cmd], [data-block], [data-list], [data-quote]");
      if (!tool || editMode !== "preview") return;
      if (tool.dataset.quote != null) {
        const preview = els.detailPane.querySelector(".js-preview");
        const done = toggleQuote(preview);
        if (!done) setStatus("Quote works on the paragraph the cursor is in, or the paragraphs selected.");
        preview?.focus();
        updateToolbarPressed();
        return;
      }
      if (tool.dataset.list) {
        const preview = els.detailPane.querySelector(".js-preview");
        const moved = tool.dataset.list === "indent" ? indentListItems(preview) : outdentListItems(preview);
        if (!moved) {
          setStatus(
            tool.dataset.list === "indent"
              ? "Indent works on a list item after the first in its list: it goes under the item above."
              : "Outdent works on an item in a list inside another list."
          );
        }
        preview?.focus();
        return;
      }
      if (tool.dataset.block) {
        document.execCommand("formatBlock", false, `<${tool.dataset.block}>`);
      } else {
        document.execCommand(tool.dataset.cmd, false, null);
      }
      els.detailPane.querySelector(".js-preview")?.focus();
      updateToolbarPressed();
    });

    const undoBtn = q(".js-undo");
    undoBtn.hidden = job.history.length === 0;
    if (job.history.length > 0) {
      undoBtn.addEventListener("click", () => undoRevision(job.id));
    }

    q(".js-copy-html").addEventListener("click", (e) =>
      copyToClipboard(job.resultHtml, e.currentTarget, "HTML")
    );
    q(".js-copy-text").addEventListener("click", (e) =>
      copyToClipboard(job.resultText, e.currentTarget, "text")
    );
    q(".js-remove").addEventListener("click", () => removeJob(job.id));
    // Only for a slide with a description to put on the page.
    const pageBtn = q(".js-slide-page");
    pageBtn.hidden = !(job.state === "done" && !isBlankDescription(job));
    pageBtn.addEventListener("click", (e) => {
      const wrap = e.currentTarget.closest(".more-wrap");
      wrap.querySelector(".js-more-menu").hidden = true;
      wrap.querySelector(".js-more").setAttribute("aria-expanded", "false");
      downloadSlidePage(job.id);
    });
    wireMoreMenu(q(".js-more"), q(".js-more-menu"));

    const source = q(".js-source");
    source.hidden = false;
    q(".js-source-code").value = job.resultHtml;
    q(".js-edit-source").addEventListener("click", () => toggleSourceEdit(job.id));

    // Copy, Edit, Undo and the source all act on the description, which is
    // not what is on screen while a revision stands in its place: put away,
    // as Approve is, until Use this or Back.
    if (!q(".js-proposal-banner").hidden) {
      for (const sel of [".js-edit", ".js-copy-text", ".js-copy-html", ".js-undo"]) q(sel).hidden = true;
      source.hidden = true;
    }

    // Approve is the pane's one big button while the slide needs it. Once
    // approved there is nothing left to do, so the same button goes up
    // beside the Approved tag as a plain Un-approve.
    const bar = q(".js-approve-bar");
    const approveBtn = q(".js-approve");
    q(".js-approve-label").textContent = job.approved ? "Un-approve" : "Approve & next";
    if (job.approved) {
      approveBtn.classList.remove("btn-approve");
      approveBtn.classList.add("btn-secondary");
      approveBtn.querySelector("svg")?.remove();
      q(".js-status-actions").append(approveBtn);
    } else {
      // Not while a revision stands in the description's place: the banner
      // over it has Use this and Back instead.
      bar.hidden = !!(showingProposal && showingProposal.jobId === job.id);
    }
    approveBtn.addEventListener("click", () => toggleApprove(job.id));
  } else {
    // Pending / running / failed / invalid
    const pane = q(".js-pending");
    pane.hidden = false;
    const title = q(".js-pending-title");
    const body = q(".js-pending-body");
    const detail = q(".js-pending-detail");
    const primary = q(".js-pending-primary");
    const ocrBtn = q(".js-pending-ocr");
    const writeBtn = q(".js-pending-write");
    const remove = q(".js-pending-remove");

    ocrBtn.addEventListener("click", () => describeSingleJob(job.id, "ocr"));
    writeBtn.addEventListener("click", () => startWriting(job.id));
    remove.disabled = job.state === "describing";
    remove.addEventListener("click", () => removeJob(job.id));

    // Writing by hand touches no shared run state, so a batch is only a
    // reason to withhold it because that batch already has this slide queued
    // and would overwrite what was written. "invalid" is excluded for a
    // different reason: the export packs each description with its image, and
    // a slide whose image never decoded is dropped from the zip — a
    // description written there would go nowhere.
    writeBtn.hidden = batchRunning || job.state === "describing" || job.state === "invalid";

    // A per-slide action (describeSingleJob) is a no-op while a batch run
    // owns the shared apiKey/model/verbosity + inFlightControllers state, but
    // the button doesn't know that on its own — so any state below that would
    // otherwise offer one has to be told the batch has first claim.
    if (job.state === "describing") {
      title.textContent = "Describing this slide…";
      body.textContent =
        job.attempt > 1
          ? `Attempt ${job.attempt} — the last one hit a rate limit or a hiccup, so it's backing off and trying again.`
          : "Claude is reading the slide now. You can review other slides while this runs.";
      primary.hidden = true;
    } else if (job.state === "invalid") {
      title.textContent = "This image can't be sent.";
      // The detail line below carries the actual reason — this state covers
      // both undecodable files and the still-over-the-API-cap backstop, so
      // the body must not claim one specific cause.
      body.textContent =
        "Something about the file itself is the problem, so retrying the request won't help — the note below says what. Re-export the slide and add it again.";
      detail.hidden = false;
      detail.textContent = job.error || "unknown error";
      primary.hidden = true;
    } else if (job.state === "error") {
      // Checked before the queued/waiting branch: a slide that already
      // failed mid-batch should show its error, not claim to be queued.
      title.textContent = "This one didn't come back.";
      // Only rate limits, server errors, and network hiccups are retried —
      // a 400/401 fails on the first attempt, and claiming "four tries" or
      // suggesting a wait would be wrong for those (bad key, bad request).
      body.textContent =
        job.errorKind === "refusal"
          ? "The model declined this slide rather than failing — the key and the request were fine. The note below says what to try instead."
          : job.attempt >= MAX_ATTEMPTS
            ? "The API returned an error after four tries. Waiting a moment and retrying usually clears a rate limit."
            : "The API rejected this request outright — the error below says why. Fix the cause (often the API key) before retrying.";
      detail.hidden = false;
      detail.textContent = job.error || "unknown error";
      primary.textContent = "Retry this slide";
      primary.hidden = batchRunning; // retry is a no-op while a run owns the shared state
      primary.addEventListener("click", () => describeSingleJob(job.id));
    } else if (job.state === "canceled") {
      // Also checked before the queued/waiting branch — while a stopped
      // batch drains, an already-canceled slide shouldn't claim "Queued".
      if (job.requestSent) {
        title.textContent = "Stopped mid-request.";
        body.textContent =
          "The request for this slide had already been sent when you stopped, so it may still be billed — but nothing came back, and nothing was kept.";
      } else {
        title.textContent = "Stopped before this one ran.";
        body.textContent = "Nothing was sent for this slide, so nothing was charged.";
      }
      primary.textContent = "Describe this slide";
      primary.hidden = batchRunning;
      primary.addEventListener("click", () => describeSingleJob(job.id, "describe"));
      ocrBtn.hidden = batchRunning;
    } else if (batchRunning) {
      if (runScope === "batch") {
        title.textContent = "Queued.";
        body.textContent = "Waiting for other slides in this batch to finish first.";
      } else {
        title.textContent = "Waiting.";
        body.textContent =
          "Another slide is being described right now — this one can run when it finishes.";
      }
      primary.hidden = true;
    } else {
      title.textContent = "Not described yet.";
      body.textContent = job.resized
        ? `Ready to go — resized to ${job.width}×${job.height} so the request stays small.`
        : "Ready to go.";
      primary.textContent = "Describe this slide";
      primary.addEventListener("click", () => describeSingleJob(job.id, "describe"));
      ocrBtn.hidden = false;
    }
  }

  // renderDetail rebuilds the whole template, so <details> would snap shut on
  // every re-render — including right after saving a source edit, where the
  // panel is exactly what the user is looking at.
  const sourceWasOpen = els.detailPane.querySelector(".js-source")?.open;
  const newSource = frag.querySelector(".js-source");
  if (newSource && sourceWasOpen) newSource.open = true;

  // Same problem for keyboard focus: replaceChildren discards the control
  // the user just activated (Approve & next, Save changes, Retry…), dropping
  // focus to <body> — a keyboard or screen-reader user would have to re-Tab
  // from the top of the page after every single action. Restore focus to the
  // rebuilt pane's equivalent control, or the pane itself as a fallback.
  const active = document.activeElement;
  let focusSel = null;
  if (active && els.detailPane.contains(active)) {
    const jsClass = [...active.classList].find((c) => c.startsWith("js-"));
    // Focus in the editable preview means an edit was just saved — the Edit
    // button (now reading "Edit" again) is the natural continuation; the
    // preview div itself isn't focusable.
    focusSel = jsClass === "js-preview" ? ".js-edit" : jsClass ? `.${jsClass}` : null;
    // A button that is one of several alike (each revision has a Preview)
    // is found again by its own key, not as the first of its kind.
    if (active.dataset.focusKey) focusSel = `[data-focus-key="${active.dataset.focusKey}"]`;
  }
  // Typing in the message box: the cursor stays where it was, not at the end.
  const caret =
    active && els.detailPane.contains(active) && typeof active.selectionStart === "number" && active.tagName === "TEXTAREA"
      ? { start: active.selectionStart, end: active.selectionEnd }
      : null;
  // Where the conversation was scrolled to, and how long it was: it moves to
  // the newest message only when there is a new one, not on every redraw.
  const oldLog = els.detailPane.querySelector(".js-discuss-log");
  const oldScroll = oldLog && oldLog.dataset.jobId === job.id ? { top: oldLog.scrollTop, count: oldLog.children.length } : null;

  els.detailPane.replaceChildren(frag);
  els.detailPane.hidden = false;
  const log = els.detailPane.querySelector(".js-discuss-log");
  if (log && !log.closest("[hidden]")) {
    log.dataset.jobId = job.id;
    log.scrollTop = oldScroll && log.children.length <= oldScroll.count ? oldScroll.top : log.scrollHeight;
  }

  if (focusSel) {
    const target = els.detailPane.querySelector(focusSel);
    if (target && !target.hidden && !target.disabled && !target.closest("[hidden]")) {
      target.focus();
      if (caret && target.tagName === "TEXTAREA" && !target.readOnly) target.setSelectionRange(caret.start, caret.end);
    } else {
      els.detail.focus();
    }
  }
}

// ---------- Approve & edit ----------

/** "Keep this description": the warning that the slide before changed, or
    that this was written without it, is answered without describing again. */
function keepDescription(jobId) {
  const job = jobs.get(jobId);
  if (!job) return;
  commitPendingEdit();
  if (!keepAgainstPrevious(job)) return;
  markDirty();
  renderRailRow(job);
  renderDetail();
  updateControls();
  updateOverallStatus();
  // The button has gone with the warning: on to what comes next, approving.
  (els.detailPane.querySelector(".js-approve") || els.detail).focus();
  setStatus(`Kept the description of ${job.name} as it is.`);
}

function toggleApprove(jobId) {
  const job = jobs.get(jobId);
  if (!job || job.state !== "done") return;
  commitPendingEdit(); // approve what's on screen, not the pre-edit version
  // An empty hand-written draft has just been discarded by that commit, or
  // was restored empty from an autosave written while the editor was open.
  // Either way there is nothing to put in the export.
  if (job.state !== "done" || isBlankDescription(job)) {
    setStatus(`Nothing to approve for ${job.name} yet — write a description first.`);
    return;
  }
  // What is on screen is a revision, not the description: approving would
  // approve words the reviewer is not looking at.
  if (!job.approved && showingProposal && showingProposal.jobId === job.id) {
    setStatus("That's a revision you're looking at, not the description. Use it, or go back to the description, before approving.");
    return;
  }
  job.approved = !job.approved;
  // Approving with the question in front of you answers it: the person has
  // looked at it, with the slide before as it is now, and it stands.
  if (job.approved) keepAgainstPrevious(job);
  // Approved is done with: the chat closes rather than open on the next
  // slide, as it does after Use this.
  if (job.approved) discussOpen = false;
  markDirty();
  renderRailRow(job);
  renderDependents(job);
  updateControls();
  updateOverallStatus();
  if (job.approved) {
    setStatus(`${job.name} approved.`);
    selectNextUnapproved();
  } else {
    renderDetail();
    setStatus(`${job.name} un-approved.`);
  }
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

/** Reflect whether the current selection is bold/italic on the toggle
    buttons — without this a screen-reader user can't tell the state. */
function updateToolbarPressed() {
  if (editMode !== "preview") return;
  const toolbar = els.detailPane.querySelector(".js-edit-toolbar");
  if (!toolbar || toolbar.hidden) return;
  toolbar
    .querySelector('[data-cmd="bold"]')
    ?.setAttribute("aria-pressed", String(document.queryCommandState("bold")));
  toolbar
    .querySelector('[data-cmd="italic"]')
    ?.setAttribute("aria-pressed", String(document.queryCommandState("italic")));
  toolbar
    .querySelector("[data-quote]")
    ?.setAttribute("aria-pressed", String(!!quoteAtSelection(els.detailPane.querySelector(".js-preview"))));
}
document.addEventListener("selectionchange", updateToolbarPressed);

// ---------- Writing a description by hand ----------
//
// Not every description has to come from the model. Someone may already have
// the text — written earlier, supplied by the department, carried over from a
// previous course — and the only thing they want from this app is the review,
// export and MathML plumbing around it. Before this, the editor was reachable
// only through a description, so getting your own words in meant paying for a
// request whose output you were about to delete.
//
// A hand-written description is a normal "done" job in every respect: it
// reviews, edits, approves and exports the same way. Two things mark it —
// job.authored (nobody but a person has ever written this one) and the absence
// of usedModel/durationMs, since no request was ever made.

/**
 * Whether a description is empty enough that approving it would put nothing in
 * the export. Not a text test alone: domFragmentToText drops <math>, so an
 * equations-only description has no text but plenty of content.
 */
function isBlankDescription(job) {
  if (job.resultText.trim()) return false;
  return !/<(math|img|table)[\s>]/i.test(job.resultHtml);
}

/** Flip a not-yet-described slide into an empty description and open the
    editor on it. Nothing is sent anywhere. */
function startWriting(jobId) {
  const job = jobs.get(jobId);
  if (!job || batchRunning || job.resultHtml) return;
  job.authored = true;
  // Where to put the slide back if they leave the box empty — an invalid
  // image must not come back as "pending" and slip into the next batch.
  job.priorState = job.state;
  job.state = "done";
  job.approved = false;
  // An empty contenteditable has no block to type into: Chromium puts the
  // caret nowhere useful and formatBlock has nothing to act on. One empty
  // paragraph is the smallest thing that behaves like a document.
  job.resultHtml = "<p><br></p>";
  job.resultText = "";
  renderJobState(job);
  toggleEdit(job.id);
  setStatus(
    `Writing a description for ${job.name}. Nothing is sent to Claude — ` +
      `save it with Save changes, or leave it empty to go back.`
  );
}

/** The ⋯ menu on a slide: a show-and-hide panel of real buttons, as the
    rail's menus are. Escape or a click elsewhere closes it. */
function wireMoreMenu(button, menu) {
  const close = (refocus) => {
    if (menu.hidden) return;
    menu.hidden = true;
    button.setAttribute("aria-expanded", "false");
    if (refocus) button.focus();
  };
  button.addEventListener("click", () => {
    const open = menu.hidden;
    menu.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
    if (open) menu.querySelector("button")?.focus();
  });
  const wrap = button.parentElement;
  wrap.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !menu.hidden) {
      e.stopPropagation();
      close(true);
    }
  });
  // As the rail's menus: closed when focus goes to something else, and by a
  // click elsewhere (below), not when a click sends focus nowhere.
  wrap.addEventListener("focusout", (e) => {
    if (e.relatedTarget && !wrap.contains(e.relatedTarget)) close(false);
  });
}

// The slide's ⋯ menu closes on a click anywhere but in it.
document.addEventListener("click", (e) => {
  const menu = els.detailPane.querySelector(".js-more-menu:not([hidden])");
  if (!menu || menu.parentElement.contains(e.target)) return;
  menu.hidden = true;
  menu.parentElement.querySelector(".js-more")?.setAttribute("aria-expanded", "false");
});

/** Undo startWriting: the box was left empty, so the slide was never really
    described. Puts it back where it came from rather than leaving an empty
    "needs review" description that could be approved into the export. */
function discardAuthoring(job) {
  job.state = job.priorState || "pending";
  job.priorState = null;
  job.authored = false;
  job.edited = false;
  job.approved = false;
  job.resultHtml = "";
  job.resultText = "";
  job.mathWarning = null;
  // Every entry can only be a draft of the blank description being discarded
  // — there was no model description under it to go back to.
  job.history = [];
}

function toggleEdit(jobId) {
  const job = jobs.get(jobId);
  if (!job) return;

  // Commit the other surface FIRST: its commit rebuilds the whole detail
  // pane, so any node captured before it would be detached from the DOM
  // and setting contenteditable on it would do nothing visible.
  if (editMode === "source") commitSourceEdit();

  const preview = els.detailPane.querySelector(".js-preview");
  const label = els.detailPane.querySelector(".js-edit-label");
  if (!preview) return;

  if (editMode !== "preview") {
    editMode = "preview";
    preview.setAttribute("contenteditable", "true");
    // Formatting must come out as tags (<b>, <i>) — inline styles would be
    // stripped by the sanitizer on save, silently losing the formatting.
    document.execCommand("styleWithCSS", false, "false");
    const toolbar = els.detailPane.querySelector(".js-edit-toolbar");
    if (toolbar) toolbar.hidden = false;
    preview.focus();
    if (label) label.textContent = "Save changes";
  } else {
    commitEdit();
  }
}

/** Re-sanitize whatever the user typed before it becomes the stored result. */
function commitEdit() {
  const job = selectedJob();
  const preview = els.detailPane.querySelector(".js-preview");
  if (!job || !preview) {
    editMode = null;
    return;
  }
  const fragment = sanitizeHtmlFragment(preview.innerHTML);
  const holder = document.createElement("div");
  holder.appendChild(fragment.cloneNode(true));

  // Checked before history is touched: discarding an empty hand-written draft
  // has to leave nothing behind, including an "Undo revision" offering to
  // restore the empty box.
  if (job.authored && isBlankDescription({ resultHtml: holder.innerHTML, resultText: domFragmentToText(fragment) })) {
    editMode = null;
    preview.removeAttribute("contenteditable");
    discardAuthoring(job);
    renderJobState(job);
    updateControls();
    markDirty();
    setStatus(`Nothing written for ${job.name} — it's back to not described yet.`);
    return;
  }

  job.history.push(snapshotOf(job));
  job.resultHtml = holder.innerHTML;
  job.resultText = domFragmentToText(fragment);
  job.edited = true;
  // Rewritten, it is no longer the shortcut's "Same as": unless it still
  // says just that, it is a description of its own (isSameAsPrevious).
  job.sameAsPrevious = false;
  job.mathWarning = null;
  // A person has taken the text over; if the model's version was cut off,
  // the warning about that is theirs to have acted on.
  job.truncated = false;
  editMode = null;
  preview.removeAttribute("contenteditable");
  // The rail too, not just the pane: a hand-written slide reads "Writing…"
  // until there are words in it, and saving is exactly when that stops
  // being true.
  renderRailRow(job);
  renderDependents(job);
  renderDetail();
  updateControls();
  markDirty();
  setStatus(
    job.authored
      ? `Your description of ${job.name} was saved.`
      : `Your edits to ${job.name} were saved.`
  );
}

/** Raw-source counterpart to toggleEdit/commitEdit — the only way to fix a
    mistagged element, since contenteditable on the rendered preview can
    change text and formatting but never a tag name. */
function toggleSourceEdit(jobId) {
  const job = jobs.get(jobId);
  if (!job) return;

  // Commit the other surface FIRST — its commit rebuilds the pane, so the
  // textarea must be queried after, or readOnly lands on a detached node.
  if (editMode === "preview") commitEdit();

  const textarea = els.detailPane.querySelector(".js-source-code");
  const label = els.detailPane.querySelector(".js-edit-source-label");
  if (!textarea) return;

  if (editMode !== "source") {
    editMode = "source";
    textarea.readOnly = false;
    textarea.focus();
    if (label) label.textContent = "Save source";
  } else {
    commitSourceEdit();
  }
}

/** Re-sanitize the raw HTML the user typed before it becomes the stored
    result — the browser's own HTML parser (inside sanitizeHtmlFragment)
    tolerates the same malformed/unclosed markup it always would. */
function commitSourceEdit() {
  const job = selectedJob();
  const textarea = els.detailPane.querySelector(".js-source-code");
  if (!job || !textarea) {
    editMode = null;
    return;
  }
  const fragment = sanitizeHtmlFragment(textarea.value);
  const holder = document.createElement("div");
  holder.appendChild(fragment.cloneNode(true));

  // Same discard path as commitEdit — emptying the source is as much a "never
  // mind" as emptying the rendered preview.
  if (job.authored && isBlankDescription({ resultHtml: holder.innerHTML, resultText: domFragmentToText(fragment) })) {
    editMode = null;
    textarea.readOnly = true;
    discardAuthoring(job);
    renderJobState(job);
    updateControls();
    markDirty();
    setStatus(`Nothing written for ${job.name} — it's back to not described yet.`);
    return;
  }

  job.history.push(snapshotOf(job));
  job.resultHtml = holder.innerHTML;
  job.resultText = domFragmentToText(fragment);
  job.edited = true;
  // Rewritten, it is no longer the shortcut's "Same as": unless it still
  // says just that, it is a description of its own (isSameAsPrevious).
  job.sameAsPrevious = false;
  job.mathWarning = null;
  // A person has taken the text over; if the model's version was cut off,
  // the warning about that is theirs to have acted on.
  job.truncated = false;
  editMode = null;
  textarea.readOnly = true;
  renderRailRow(job); // same reason as commitEdit
  renderDependents(job);
  renderDetail();
  updateControls();
  markDirty();
  setStatus(
    job.authored
      ? `Your description of ${job.name} was saved.`
      : `Your edits to ${job.name} were saved.`
  );
}

/**
 * What a history entry has to carry for undo to be honest: the text, and the
 * state that only makes sense alongside that text — whether a person edited
 * it, the parse-time equation warning (which cannot be recomputed from the
 * parsed tree), whether the model was cut off, and which model produced it.
 * Approval is deliberately not here — see undoRevision.
 */
function snapshotOf(job) {
  return {
    html: job.resultHtml,
    text: job.resultText,
    edited: !!job.edited,
    // Undoing a "Describe with Claude instead" has to put back not just the
    // words a person wrote but the fact that they wrote them — otherwise the
    // restored description claims a model that never produced it.
    authored: !!job.authored,
    mathWarning: job.mathWarning || null,
    truncated: !!job.truncated,
    usedModel: job.usedModel || null,
    durationMs: Number.isFinite(job.durationMs) ? job.durationMs : null,
    // What the request that produced THIS text cost. It travels with the text
    // so that undoing back to an earlier description also puts back that
    // description's cost, instead of labelling old words with a new price.
    // The session ledger is untouched by undo — see `spend`.
    usage: job.usage || null,
    costUsd: Number.isFinite(job.costUsd) ? job.costUsd : null,
    costMeasured: !!job.costMeasured,
    // What this text was written with in view, so undo puts that back too.
    contextFrom: job.contextFrom || null,
    sameAsPrevious: !!job.sameAsPrevious,
    // A transcription or a description: the text is one or the other, so a
    // failed Text only, or an Undo, puts the mode back with it.
    textOnly: !!job.textOnly,
  };
}

function restoreSnapshot(job, snap) {
  job.resultHtml = snap.html;
  job.resultText = snap.text;
  // Entries from older saves and from imported project files hold {html,
  // text} only; leave the rest of the job alone rather than blanking it.
  if ("edited" in snap) job.edited = !!snap.edited;
  if ("authored" in snap) job.authored = !!snap.authored;
  if ("mathWarning" in snap) job.mathWarning = snap.mathWarning || null;
  if ("truncated" in snap) job.truncated = !!snap.truncated;
  if ("usedModel" in snap) job.usedModel = snap.usedModel || null;
  if ("durationMs" in snap) job.durationMs = snap.durationMs;
  if ("usage" in snap) {
    job.usage = snap.usage || null;
    job.costUsd = Number.isFinite(snap.costUsd) ? snap.costUsd : null;
    job.costMeasured = !!snap.costMeasured;
  }
  if ("contextFrom" in snap) job.contextFrom = validContextRecord(snap.contextFrom);
  if ("sameAsPrevious" in snap) job.sameAsPrevious = !!snap.sameAsPrevious;
  if ("textOnly" in snap) job.textOnly = !!snap.textOnly;
}

/**
 * A slide's discussion read back from a project file or the shared folder:
 * untrusted, so each message is checked, its words kept as plain text (they
 * are only ever shown as text) and a revision's markup sanitised like any
 * description.
 */
function validDiscussion(raw, sanitizeToStored) {
  if (!Array.isArray(raw)) return [];
  const kept = raw.slice(-200);
  // Cut short, it may start on a reply: the API takes a conversation that
  // starts with the person, so it starts at their first message.
  const start = kept.findIndex((m) => m && m.role === "user");
  return (start === -1 ? [] : kept.slice(start)).flatMap((m) => {
    if (!m || typeof m !== "object" || (m.role !== "user" && m.role !== "assistant")) return [];
    if (typeof m.text !== "string") return [];
    const kept = { role: m.role, text: m.text.slice(0, 20000) };
    if (DISCUSS_MODES.has(m.mode)) kept.mode = m.mode;
    if (m.role === "assistant") {
      if (m.revision && typeof m.revision.html === "string") {
        const stored = sanitizeToStored(m.revision.html);
        kept.revision = { html: stored.html, text: stored.text };
      } else {
        kept.revision = null;
      }
      kept.model = MODEL_LADDER.includes(m.model) ? m.model : null;
      // The usage goes with the cost, as on a slide: used, a revision's cost
      // is shown with what it was for, and is kept on the next save. Files
      // from before kept the cost alone; that still counts in the chat.
      const saved = sanitizeSavedUsage(m);
      kept.usage = saved.usage;
      kept.costUsd = saved.usage ? saved.costUsd : Number.isFinite(m.costUsd) && m.costUsd >= 0 ? m.costUsd : null;
      kept.costMeasured = saved.usage ? saved.costMeasured : !!m.costMeasured;
      kept.contextFrom = validContextRecord(m.contextFrom);
      if (typeof m.textOnly === "boolean") kept.textOnly = m.textOnly;
    }
    return [kept];
  });
}

/** A contextFrom read back from a save or a project file, or null. */
function validContextRecord(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.image !== "string") return null;
  const mark = (v) => (typeof v === "string" ? v : null);
  const c = raw.checked;
  return {
    image: raw.image,
    html: typeof raw.html === "string" ? raw.html : null,
    ...(raw.missing === true ? { missing: true } : {}),
    ...(c && typeof c === "object" ? { checked: { image: mark(c.image), html: mark(c.html) } } : {}),
  };
}

function undoRevision(jobId) {
  const job = jobs.get(jobId);
  if (!job || job.history.length === 0) return;
  // An uncommitted edit commits first (pushing onto history), so "undo"
  // then pops that same entry — i.e. undoing mid-edit undoes the edit,
  // instead of invisibly reverting underneath the editor.
  commitPendingEdit();
  restoreSnapshot(job, job.history.pop());
  // The description on screen is no longer the one that was approved, so it
  // needs a look again — the same rule refineJob applies to a revision.
  // Without this, refine → approve → undo exported unreviewed content.
  job.approved = false;
  renderJobState(job);
  setStatus(`Reverted ${job.name} to the previous description.`);
}

// ---------- File input / drag & drop ----------

els.newBatchBtn.addEventListener("click", newBatch);
els.railSortBtn.addEventListener("click", sortByPosition);
// Saves in place without opening the dialog — the point of the button is to
// be one click at the moment work is about to be cleared. setError is cleared
// first so a previous failure does not sit under a save that then succeeds.
els.railSaveBtn.addEventListener("click", () => {
  setError("");
  // A lecture opened from the shared folder is saved back there: the rail's
  // Save means "save this lecture", wherever it lives. The Projects dialog's
  // "Save current batch", under "In this browser", always means the browser.
  if (folderLecture) saveFolderLecture({ explicit: true });
  else saveCurrentProject();
});

[els.fileInput, els.railFileInput].forEach((input) => {
  input.addEventListener("change", (e) => {
    addFiles(e.target.files);
    input.value = "";
  });
});

["dragenter", "dragover"].forEach((evt) => {
  els.app.addEventListener(evt, (e) => {
    if (!e.dataTransfer || ![...e.dataTransfer.types].includes("Files")) return;
    e.preventDefault();
    els.dropZone.classList.add("dragover");
  });
});

["dragleave", "drop"].forEach((evt) => {
  els.app.addEventListener(evt, (e) => {
    e.preventDefault();
    els.dropZone.classList.remove("dragover");
  });
});

els.app.addEventListener("drop", async (e) => {
  // Taken before anything is awaited: a drop's items are readable only
  // while the event is being handled.
  const entries = [...(e.dataTransfer.items || [])]
    .map((item) => (typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null))
    .filter(Boolean);
  if (entries.some((entry) => entry.isDirectory)) {
    addFolderFiles(await filesFromEntries(entries));
    return;
  }
  if (e.dataTransfer.files && e.dataTransfer.files.length) {
    addFiles(e.dataTransfer.files);
  }
});

// ---------- The rail's Add and ⋯ menus ----------
// Show-and-hide panels of real buttons and file inputs, not ARIA menus: Tab
// reaches every item, Escape closes and returns to the button, and choosing
// an item or clicking elsewhere closes it.

function closeRailMenus(except) {
  for (const [button, menu] of [[els.railAddBtn, els.railAddMenu], [els.railMoreBtn, els.railMoreMenu]]) {
    if (button === except) continue;
    menu.hidden = true;
    button.setAttribute("aria-expanded", "false");
  }
}

[[els.railAddBtn, els.railAddMenu], [els.railMoreBtn, els.railMoreMenu]].forEach(([button, menu]) => {
  button.addEventListener("click", () => {
    const open = menu.hidden;
    closeRailMenus(button);
    menu.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
    if (open) menu.querySelector("input, button")?.focus();
  });
  const wrap = button.closest(".rail-menu-wrap");
  wrap.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !menu.hidden) {
      e.stopPropagation();
      closeRailMenus();
      button.focus();
    }
  });
  // Tabbing on past the last item closes it, so it is not left drawn over the
  // rows the focus has moved to. (A file picker opening takes focus to no
  // element, and closes it too, as choosing the item would.)
  // Only when focus goes to something else: Safari and Firefox on macOS give
  // a clicked button no focus, so pressing on an item sends focus nowhere,
  // and closing then left the click to land on nothing. A click elsewhere
  // closes it below.
  wrap.addEventListener("focusout", (e) => {
    if (!menu.hidden && e.relatedTarget && !wrap.contains(e.relatedTarget)) closeRailMenus();
  });
});
document.addEventListener("click", (e) => {
  if (!e.target.closest(".rail-menu-wrap")) closeRailMenus();
});
// Choosing a file closes the menu; so does cancelling the picker, which
// fires no event here, at the next click anywhere.
[els.railFileInput, els.railFolderInput].forEach((input) => input.addEventListener("change", () => closeRailMenus()));
els.railVideoItem.addEventListener("click", () => {
  closeRailMenus();
  openVideoDialog();
});
els.newBatchBtn.addEventListener("click", () => closeRailMenus());

[els.folderInput, els.railFolderInput].forEach((input) => {
  input.addEventListener("change", (e) => {
    addFolderFiles(e.target.files);
    input.value = "";
  });
});

// ---------- Keyboard review ----------

function typingInFormField(target) {
  if (!target) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  // Any open dialog, not a list of specific ones: showModal() makes the page
  // inert to focus and pointers but does nothing to keydown, which still
  // bubbles from inside the dialog to this listener. A named allow-list means
  // every dialog added later silently inherits the review shortcuts.
  if (document.querySelector("dialog[open]") || !els.onboarding.hidden) return;
  if (typingInFormField(e.target)) return;
  if (jobs.size === 0) return;

  if (e.key === "ArrowRight") {
    e.preventDefault();
    selectRelative(1);
  } else if (e.key === "ArrowLeft") {
    e.preventDefault();
    selectRelative(-1);
  } else if (e.key === "a" || e.key === "A") {
    const job = selectedJob();
    if (job && job.state === "done") {
      e.preventDefault();
      toggleApprove(job.id);
    }
  }
});

// ---------- Batch processing ----------

els.describeBtn.addEventListener("click", () => {
  if (runnableJobs().length === 0) {
    selectNextUnapproved();
    return;
  }
  runBatch();
});

els.stopBtn.addEventListener("click", () => {
  cancelRequested = true;
  // The button is about to disable (and later hide) while focused, which
  // would silently drop keyboard focus to <body>.
  if (document.activeElement === els.stopBtn) els.detail.focus();
  els.stopBtn.disabled = true;
  setStatus("Stopping — finishing in-flight requests…");
  inFlightControllers.forEach((c) => c.abort());
});

function strongerModel(modelId) {
  const idx = MODEL_LADDER.indexOf(modelId);
  if (idx === -1 || idx === MODEL_LADDER.length - 1) return null;
  return MODEL_LADDER[idx + 1];
}

async function runBatch() {
  if (batchRunning) return;
  const apiKey = els.apiKey.value.trim();
  if (!apiKey) {
    setError(NO_KEY_ERROR);
    openSettings();
    return;
  }

  const runnable = runnableJobs();
  if (runnable.length === 0) return;

  const model = els.model.value.trim() || "claude-sonnet-5";
  const verbosity = currentVerbosity();

  setError("");
  batchRunning = true;
  runScope = "batch";
  cancelRequested = false;
  els.stopBtn.disabled = false;
  els.progressCard.hidden = false;
  // The Describe card — and the button inside it that was just activated —
  // hides in the renderAll below. Hiding the focused element drops keyboard
  // focus to <body>; Stop is the natural next control, and it is visible now.
  if (document.activeElement === els.describeBtn) els.stopBtn.focus();
  // renderAll (not just updateControls) so every not-yet-picked-up rail row
  // and the detail pane immediately read "Queued" instead of their old,
  // now-stale "ready to describe" view — otherwise they won't refresh until
  // their own turn comes up.
  renderAll();

  runnable.forEach((job) => {
    job.attempt = 0;
    job.error = null;
  });

  showProgress(0, runnable.length);

  await runSegments(runnable, BATCH_CONCURRENCY, (job) => describeOne(job, { apiKey, model, verbosity }));

  batchRunning = false;
  runScope = null;
  els.progressCard.hidden = true;
  renderAll();

  // The aggregate status line only gives a failure count; name the specific
  // slides so a screen-reader user doesn't have to hunt through the list to
  // find out which ones need a retry.
  const failed = runnable.filter((job) => job.state === "error");
  if (failed.length > 0) {
    const names = failed.map((job) => job.name).join(", ");
    setError(`Couldn't describe: ${names}. Open each one to retry it.`);
  } else {
    const firstUnapproved = jobList().find((j) => j.state === "done" && !j.approved);
    if (firstUnapproved) selectJob(firstUnapproved.id);
  }
}

/** Re-run one slide with a revision instruction and/or a stronger model. */
async function refineJob(jobId, revisionKey, overrideModel) {
  const job = jobs.get(jobId);
  if (!job || batchRunning) return;
  const apiKey = els.apiKey.value.trim();
  if (!apiKey) {
    setError(NO_KEY_ERROR);
    openSettings();
    return;
  }
  // Otherwise the editMode guard hides the whole revision run, and saving
  // afterward would overwrite the fresh revision with stale preview text.
  commitPendingEdit();
  job.history.push(snapshotOf(job));
  job.attempt = 0;
  job.error = null;

  // The refine buttons steer the slide's MODE, not just this one request —
  // job.textOnly selects the prompt in buildSystemPrompt, so it is the whole
  // of the mode — it survives Retry and Redo with a stronger model without
  // each caller knowing about it. "Text only" turns it on; "More detail" is a
  // request for narrative, so it turns it off; "Shorter" leaves it as it is,
  // since a shorter transcription is still a transcription.
  if (revisionKey === "textOnly") job.textOnly = true;
  else if (revisionKey === "more") job.textOnly = false;
  // REVISIONS has no textOnly entry any more — the flag above carries it, so
  // that key contributes no appended text.
  const revision = (revisionKey && REVISIONS[revisionKey]) || "";

  batchRunning = true;
  runScope = "single";
  // Stale from a previous batch's Stop — only runBatch resets it, so without
  // this, describeOne would instantly re-cancel instead of running.
  cancelRequested = false;
  renderAll();

  await describeOne(job, {
    apiKey,
    model: overrideModel || job.usedModel || els.model.value,
    verbosity: currentVerbosity(),
    revision,
    forceRequest: true,
  });

  batchRunning = false;
  runScope = null;
  if (job.state !== "done") {
    // The revision failed — put the previous (still good) description back
    // instead of hiding it behind an error pane, whose Retry button wouldn't
    // even carry the revision instruction.
    restoreSnapshot(job, job.history.pop());
    setError(
      `Couldn't revise ${job.name}: ${(job.error || "the request didn't finish").replace(/\.$/, "")}. ` +
        `The previous description is untouched.`
    );
    job.state = "done";
    job.error = null;
  } else {
    // A successful revision replaces the description, so it needs review again.
    job.approved = false;
  }
  renderAll();
}

function showProgress(completed, total) {
  els.progressCard.hidden = false;
  els.progressLabel.textContent = `Describing slides — ${completed} of ${total} done`;
  els.progressFill.style.width = `${total ? Math.round((completed / total) * 100) : 0}%`;
}

/**
 * The jobs a segment at a time, `limit` segments side by side, and within a
 * segment one slide after another, in rail order: each is described with the
 * one before it finished and in view. A batch of one segment, the usual case
 * today, so runs one slide at a time.
 */
async function runSegments(items, limit, worker) {
  const segments = new Map();
  for (const item of items) {
    const key = segmentKey(item);
    if (!segments.has(key)) segments.set(key, []);
    segments.get(key).push(item);
  }
  let completed = 0;
  const step = () => {
    completed += 1;
    showProgress(completed, items.length);
  };
  await runWithConcurrency([...segments.values()], limit, async (segment) => {
    // The next in the rail as it is now, not as it was when Describe all was
    // pressed: a slide moved up mid-run is described before the one it was
    // moved above, with the slide now before it in view.
    const remaining = [...segment];
    while (remaining.length > 0) {
      const position = new Map(jobList().map((job, i) => [job, i]));
      const rank = (job) => (position.has(job) ? position.get(job) : -1);
      remaining.sort((x, y) => rank(x) - rank(y));
      const item = remaining.shift();
      if (cancelRequested) {
        if (item.state === "pending" || item.state === "describing") {
          item.state = "canceled";
          renderJobState(item);
        }
      } else {
        await worker(item);
      }
      step();
    }
  });
}

/** Runs worker over items, at most `limit` at a time. */
async function runWithConcurrency(items, limit, worker) {
  let idx = 0;
  const pool = new Array(Math.min(limit, items.length)).fill(null).map(async () => {
    while (idx < items.length) await worker(items[idx++]);
  });
  await Promise.all(pool);
}

async function describeOne(job, { apiKey, model, verbosity, revision, forceRequest = false }) {
  // The job may have been removed from the queue while it was still waiting
  // for a concurrency slot — don't spend an API call describing something the
  // user already took off the list. A job with no base64 hasn't finished
  // decoding; a request for it would carry an undefined image payload.
  if (!jobs.has(job.id) || !job.base64) return;

  // The slide before this one in its segment. An identical image needs no
  // request: it is the previous visual again. Not when the slide is refined,
  // or switched to text, which ask for a new description of it on purpose.
  const prev = previousInSegment(job);
  if (!forceRequest && !job.textOnly && prev && imageIdentity(prev) && imageIdentity(prev) === imageIdentity(job)) {
    applyResult(job, SAME_AS_PREVIOUS_HTML);
    Object.assign(job, {
      sameAsPrevious: true,
      contextFrom: contextRecord(prev, null),
      state: "done",
      usedModel: null,
      usage: null,
      costUsd: null,
      costMeasured: false,
      truncated: false,
      durationMs: 0,
      edited: false,
      requestSent: false,
    });
    renderJobState(job);
    return;
  }
  // Otherwise the previous slide goes with it, with its finished description,
  // so a graph built up over several slides is described as it changes rather
  // than from scratch each time. Taken now: it is what this request is sent.
  // Not for a transcription, which is the same whatever came before.
  const context = contextFor(job, prev);

  job.state = "describing";
  job.attempt = 1;
  job.requestSent = false;
  job.errorKind = null;
  const startedAt = performance.now();
  renderJobState(job);

  while (true) {
    if (cancelRequested) {
      job.state = "canceled";
      renderJobState(job);
      return;
    }

    if (!jobs.has(job.id)) return; // removed while waiting out a retry backoff

    const controller = new AbortController();
    inFlightControllers.add(controller);

    try {
      // From here the request is on the wire — a cancel after this point is
      // an abort of a sent (possibly billable) request, not a skipped one,
      // and the canceled-state copy distinguishes the two.
      job.requestSent = true;
      const requestHeaders = {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
      };
      // Anthropic's API refuses direct browser (CORS) calls unless the page
      // opts in with this header; Parley doesn't expect it, so it is only
      // sent where it is required.
      if (keyIsAnthropic(apiKey)) {
        requestHeaders["anthropic-dangerous-direct-browser-access"] = "true";
      }
      const response = await fetch(`${apiBaseFor(apiKey)}/v1/messages`, {
        method: "POST",
        signal: controller.signal,
        headers: requestHeaders,
        body: JSON.stringify({
          model,
          // A ceiling, not a charge — only tokens actually generated are
          // billed, so headroom is free. 4096 was reachable: MathML is
          // enormously verbose (a single equation can run to hundreds of
          // tokens of <mfrac>/<msub>/<mrow>), so a math-heavy visual hit the
          // cap and came back truncated with prose that was not long at all.
          max_tokens: 16384,
          system: buildSystemPrompt(verbosity, revision, job.textOnly, !!context),
          messages: [
            {
              role: "user",
              content: [
                ...previousVisualContent(context),
                {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: job.mediaType,
                    data: job.base64,
                  },
                },
                {
                  type: "text",
                  // The transcript is grounding, not content: it sharpens
                  // terminology (the lecturer said "SSP scenarios", so the
                  // axis label isn't guessed at) without licensing the model
                  // to describe things the slide doesn't show.
                  //
                  // Transcription gets its own framing. The description
                  // version tells the model to "expand abbreviations", which
                  // is the exact thing this mode must not do — a transcript
                  // that says "Gibbs free energy" would otherwise license
                  // writing that where the image shows only ΔG.
                  text: buildUserText(job),
                },
              ],
            },
          ],
        }),
      });

      // Read the body before releasing the controller — Stop's abort() must
      // still be able to reach a request whose headers have arrived but
      // whose body is mid-stream, or that request silently completes.
      const { raw, json: payload } = await readResponseBody(response);
      inFlightControllers.delete(controller);
      const errorMessage = () =>
        payload ? apiErrorMessage(payload, response.status) : nonJsonDiagnostic(response, raw);

      if (response.status === 429 || response.status >= 500) {
        if (job.attempt >= MAX_ATTEMPTS) {
          throw new Error(errorMessage());
        }
        const retryAfterHeader = parseFloat(response.headers.get("retry-after"));
        await sleep(retryDelay(job.attempt, retryAfterHeader));
        if (cancelRequested) {
          job.state = "canceled";
          renderJobState(job);
          return;
        }
        job.attempt += 1;
        renderJobState(job); // updates the "retry N" status for the next attempt
        continue;
      }

      if (!response.ok) {
        throw new Error(errorMessage());
      }

      if (!payload) {
        throw new Error(nonJsonDiagnostic(response, raw));
      }
      if (!Array.isArray(payload.content)) {
        throw new Error("Unexpected response shape from the API.");
      }

      // A refusal is a 200 with no text, which used to fall through to "did
      // not return any text content" and, because it fails on attempt 1,
      // the error pane's "fix the cause (often the API key)" advice. The key
      // is fine; the model declined this particular image.
      if (payload.stop_reason === "refusal") {
        job.errorKind = "refusal";
        throw new Error(
          "The model declined to describe this image (stop reason: refusal). Sending it again " +
            "unchanged will get the same answer — try Text & math mode, a tighter crop, or a different model."
        );
      }

      const textBlock = payload.content.find((b) => b.type === "text");
      if (!textBlock || !textBlock.text) {
        throw new Error("The model did not return any text content.");
      }

      applyResult(job, textBlock.text);
      // What this request actually cost, replacing the pre-flight estimate.
      // Recorded before the job is marked done so renderJobState() below has
      // it. A response with no usage block (older proxy, unexpected shape)
      // leaves job.usage null and the slide simply shows no cost, rather than
      // showing a guess dressed up as a measurement.
      job.usage = readUsage(payload);
      if (job.usage) {
        const headerCost = reportedCostUsd(response);
        job.costUsd = headerCost != null ? headerCost : usageCostUsd(job.usage, model);
        job.costMeasured = headerCost != null;
        recordSpend(job.usage, model, headerCost);
      } else {
        // Not the cost of the description this replaces.
        job.costUsd = null;
        job.costMeasured = false;
      }
      // A 200 can still be an unfinished answer. stop_reason "max_tokens"
      // means the model ran out of room and the HTML simply stops — often
      // mid-equation, where the unterminated <math> also slips past the
      // well-formedness check, since there is no </math> for it to pair.
      job.truncated = payload.stop_reason === "max_tokens";
      job.state = "done";
      job.usedModel = model;
      job.durationMs = performance.now() - startedAt;
      job.edited = false;
      job.sameAsPrevious = false;
      // Without the slide before because it had no description yet: said, so
      // that once it has one this can be described again alongside it.
      job.contextFrom = context
        ? contextRecord(context.prev, context.html)
        : !job.textOnly && prev && prev.state !== "invalid"
          ? { image: imageFingerprint(prev), html: null, missing: true }
          : null;
      renderJobState(job);
      return;
    } catch (err) {
      inFlightControllers.delete(controller);

      if (err.name === "AbortError") {
        job.state = "canceled";
        renderJobState(job);
        return;
      }

      if (err.name === "TypeError" && job.attempt < MAX_ATTEMPTS) {
        // Likely a transient network error — retry the same as a 5xx.
        await sleep(retryDelay(job.attempt, NaN));
        if (cancelRequested) {
          job.state = "canceled";
          renderJobState(job);
          return;
        }
        job.attempt += 1;
        renderJobState(job);
        continue;
      }

      job.state = "error";
      job.error = describeFetchError(err, apiBaseFor(apiKey));
      renderJobState(job);
      return;
    }
  }
}

/** The previous slide and its description, ahead of the slide described. */
function previousVisualContent(context) {
  if (!context) return [];
  return [
    { type: "text", text: "PREVIOUS VISUAL, shown just before this one:" },
    { type: "image", source: { type: "base64", media_type: context.mediaType, data: context.base64 } },
    { type: "text", text: `ITS DESCRIPTION, already written:\n\n${context.html}` },
    { type: "text", text: "CURRENT VISUAL, the one to describe:" },
  ];
}

// ---------- Discuss with Claude ----------
//
// A conversation about one slide's description, with Claude seeing what the
// description was written from: the slide, the slide before it and its
// description, the transcript excerpt, the rules, and the description as it
// stands. Claude answers, and when a change is wanted proposes a whole
// revised description. A revision goes in only on Use this, through the same
// undo history as every other change, and puts the slide back to needing
// review: approval is still the person's.

const DISCUSS_RULES = `DISCUSSING THE DESCRIPTION
You are now talking with the member of the course team who is reviewing this description. The description as it stands is given below; they may have edited it, or written it themselves.
- Answer questions plainly and briefly, in plain text with no HTML or markdown. Say what on the slide or in the transcript your answer rests on.
- When they ask for a change, or a change is the answer to their point, propose a revised description: a sentence or two saying what you changed, then the WHOLE revised description, in the same HTML form and under the same rules as above, between <revision> and </revision>. Never a fragment, never only the changed part.
- Between <revision> and </revision> goes the description and nothing else: it is put on the course page exactly as written. Your note about what you changed goes BEFORE <revision>, never inside it.
- Propose only when a change is wanted. To explain or answer, give no revision.
- The rules above still hold in a revision. If what they ask would break one (describing what the slide does not show, quoting the transcript), say so and offer what you can do instead.`;

let discussOpen = false;
let discussSeesOpen = false; // the "What Claude sees" line, folded by default
const discussDrafts = new Map(); // job id → what is typed and not yet sent
const discussErrors = new Map(); // job id → why the last reply did not come
let discussInFlight = null; // { jobId, controller }
// { jobId, index, mode }: a revision shown in the description's place,
// "preview" (as it would read) or "compare" (its changes marked).
let showingProposal = null;

// The model a slide's conversation uses when one is picked for it; else
// the one that wrote the description, else the one in Settings.
const discussModelChoice = new Map(); // job id → model id

function discussModel(job) {
  return discussModelChoice.get(job.id) || job.usedModel || els.model.value.trim() || "claude-sonnet-5";
}

/** Stops a reply coming for this slide (or for any, with no id): the slide
    is going, and every other slide's Send would wait on it. */
function cancelDiscussion(jobId) {
  if (discussInFlight && (jobId == null || discussInFlight.jobId === jobId)) discussInFlight.controller.abort();
}

/** What Claude is given, in words, for the top of the panel. */
function discussSees(job) {
  const prev = previousInSegment(job);
  const bits = ["this slide"];
  if (contextFor(job, prev)) bits.push("the slide before it and its description");
  if (job.transcriptContext) bits.push("the transcript around it");
  bits.push(job.textOnly ? "the transcription rules" : "the rules the description was written under");
  const list = bits.length > 1 ? `${bits.slice(0, -1).join(", ")} and ${bits[bits.length - 1]}` : bits[0];
  return `Claude sees ${list}, and the description as it stands now.`;
}

/** The request: the description's own context first, then the conversation. */
function discussionRequest(job) {
  const prev = previousInSegment(job);
  // Under the rules of the mode asked for: Text only is answered by the
  // transcription rules, More detail by the description's.
  const asked = [...(job.discussion || [])].reverse().find((m) => m.role === "user");
  const textOnly = asked?.mode === "textOnly" ? true : asked?.mode === "more" ? false : job.textOnly;
  // The slide before goes with a description, never a transcription: by
  // the mode asked for, not the one the slide is in.
  const context = textOnly ? null : contextFor({ ...job, textOnly: false }, prev);
  const system = `${buildSystemPrompt(currentVerbosity(), null, textOnly, !!context)}\n\n${DISCUSS_RULES}`;
  const who = job.authored ? "a person wrote it" : job.edited ? "a person has edited it" : "you wrote it";
  const opening = [
    ...previousVisualContent(context),
    { type: "image", source: { type: "base64", media_type: job.mediaType, data: job.base64 } },
    // The instruction and the transcript's framing by the mode asked for
    // too, or Text only would come with the description's instruction.
    { type: "text", text: `THE REQUEST THE DESCRIPTION ANSWERS:\n\n${buildUserText({ ...job, textOnly })}` },
    { type: "text", text: `THE DESCRIPTION AS IT STANDS NOW (${who}):\n\n${job.resultHtml}` },
  ];
  // Turns alternate; two of a kind in a row (a message sent again after a
  // reply failed) go as one.
  const turns = [];
  for (const m of job.discussion || []) {
    const text =
      m.role === "assistant" && m.revision ? `${m.text}\n\n<revision>\n${m.revision.html}\n</revision>` : m.text;
    const last = turns[turns.length - 1];
    if (last && last.role === m.role) last.text += `\n\n${text}`;
    else turns.push({ role: m.role, text });
  }
  const messages = turns.map((t, i) => ({
    role: t.role,
    content: i === 0 ? [...opening, { type: "text", text: `THE REVIEWER:\n\n${t.text}` }] : t.text,
  }));
  return { system, messages, context, textOnly };
}

/**
 * A reply: what Claude said, and the revision in it, if it proposed one.
 * More than one revision (two versions offered) comes back in `more`, each
 * with the words before it, to be shown as revisions of their own.
 */
function parseDiscussReply(raw, truncated) {
  // A revision wrapped in a code block: the fence is not part of anything.
  const body = String(raw)
    .replace(/```[\w-]*\s*(<revision\b)/gi, "$1")
    .replace(/(<\/revision>)\s*```/gi, "$1");
  const tag = /<revision\b[^>]*>([\s\S]*?)<\/revision>/gi;
  const found = [];
  let last = 0;
  let m;
  while ((m = tag.exec(body))) {
    found.push({ before: body.slice(last, m.index), inner: m[1] });
    last = tag.lastIndex;
  }
  // An opened revision never closed is one the reply was cut off in; one only
  // mentioned in passing ("between <revision> tags") is just words.
  let tail = body.slice(last);
  if (truncated) tail = tail.replace(/<revision\b[\s\S]*$/i, "");
  if (found.length === 0) {
    const text = tail.trim();
    return { text: text || (truncated ? "The reply was cut off before it finished." : "…"), revision: null, more: [] };
  }
  const replies = found.map((f, i) => {
    const { revision, notes } = readRevision(f.inner);
    const text = [f.before.trim(), ...notes, i === found.length - 1 ? tail.trim() : ""].filter(Boolean).join("\n\n");
    return { text: text || (revision ? (i === 0 ? "Here is a revision." : "Or this:") : "…"), revision };
  });
  const [first, ...more] = replies;
  return { ...first, more };
}

/** One revision's markup, sanitised, and any note Claude wrote inside it. */
function readRevision(inner) {
  const fragment = sanitizeHtmlFragment(inner.trim());
  // A description is all headings, paragraphs and lists. Loose text at its
  // start or end, outside any of them, is Claude's note about the change
  // written inside the tags: it goes in the message, not on the course page.
  const loose = (node) =>
    node && (node.nodeType === Node.TEXT_NODE || (node.nodeType === Node.ELEMENT_NODE && node.nodeName === "BR"));
  const before = [];
  const after = [];
  while (loose(fragment.firstChild)) {
    const t = fragment.firstChild.textContent.trim();
    if (t) before.push(t);
    fragment.firstChild.remove();
  }
  while (loose(fragment.lastChild)) {
    const t = fragment.lastChild.textContent.trim();
    if (t) after.unshift(t);
    fragment.lastChild.remove();
  }
  const holder = document.createElement("div");
  holder.appendChild(fragment.cloneNode(true));
  const revision = { html: holder.innerHTML, text: domFragmentToText(fragment) };
  const empty = !revision.text.trim() && !/<(math|img|table)[\s>]/i.test(revision.html);
  return { revision: empty ? null : revision, notes: [...before, ...after] };
}

// What a quick request means for the slide's mode, as the refine buttons
// do: Text only makes it a transcription, More detail a description.
const DISCUSS_MODES = new Set(["textOnly", "more"]);

async function sendDiscussion(jobId, words, mode) {
  const job = jobs.get(jobId);
  const text = String(words || "").trim();
  if (!job || !text || discussInFlight || batchRunning) return;
  if (!els.apiKey.value.trim()) {
    setError(NO_KEY_ERROR);
    openSettings();
    return;
  }
  commitPendingEdit();
  job.discussion = [...(job.discussion || []), { role: "user", text, ...(DISCUSS_MODES.has(mode) ? { mode } : {}) }];
  discussDrafts.delete(jobId);
  markDirty();
  await requestDiscussionReply(job);
}

async function requestDiscussionReply(job) {
  // One reply at a time, never during a batch run: a second request would
  // take over discussInFlight, and the first one's end would clear it.
  if (discussInFlight || batchRunning || !jobs.has(job.id)) return;
  const apiKey = els.apiKey.value.trim();
  if (!apiKey) {
    setError(NO_KEY_ERROR);
    openSettings();
    return;
  }
  const model = discussModel(job);
  const { system, messages, context, textOnly } = discussionRequest(job);
  const prev = previousInSegment(job);
  const controller = new AbortController();
  discussInFlight = { jobId: job.id, controller };
  discussErrors.delete(job.id);
  renderDetail();
  setStatus("Claude is replying…");
  try {
    const headers = { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION };
    if (keyIsAnthropic(apiKey)) headers["anthropic-dangerous-direct-browser-access"] = "true";
    let payload = null;
    let response = null;
    for (let attempt = 1; ; attempt += 1) {
      response = await fetch(`${apiBaseFor(apiKey)}/v1/messages`, {
        method: "POST",
        signal: controller.signal,
        headers,
        body: JSON.stringify({ model, max_tokens: 16384, system, messages }),
      });
      const body = await readResponseBody(response);
      payload = body.json;
      if ((response.status === 429 || response.status >= 500) && attempt < MAX_ATTEMPTS) {
        // Stop has to end the wait too, not only a request in flight.
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, retryDelay(attempt, parseFloat(response.headers.get("retry-after"))));
          controller.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new DOMException("Stopped", "AbortError"));
          }, { once: true });
        });
        continue;
      }
      if (!response.ok) throw new Error(payload ? apiErrorMessage(payload, response.status) : nonJsonDiagnostic(response, body.raw));
      if (!payload || !Array.isArray(payload.content)) throw new Error("Unexpected response shape from the API.");
      break;
    }
    if (payload.stop_reason === "refusal") throw new Error("Claude declined to reply to that.");
    const raw = payload.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
    if (!raw) throw new Error("The reply had no text in it.");
    const usage = readUsage(payload);
    let costUsd = null;
    let costMeasured = false;
    if (usage) {
      const headerCost = reportedCostUsd(response);
      costUsd = headerCost != null ? headerCost : usageCostUsd(usage, model);
      costMeasured = headerCost != null;
      recordSpend(usage, model, headerCost);
    }
    const reply = parseDiscussReply(raw, payload.stop_reason === "max_tokens");
    if (!jobs.has(job.id)) return; // removed while Claude was replying
    const asked = [...(job.discussion || [])].reverse().find((m) => m.role === "user");
    const first = {
      role: "assistant",
      text: reply.text,
      revision: reply.revision,
      ...(asked && asked.mode ? { mode: asked.mode } : {}),
      // Whichever mode it was written in, asked for or the slide's own at the
      // time, so using it later makes the slide that mode, whatever it is by
      // then.
      textOnly,
      model,
      usage,
      costUsd,
      costMeasured,
      // What a revision was written with in view, for the context flag;
      // without the slide before, because it had no description yet, said
      // so, as describeOne says it, to be flagged once it has one.
      contextFrom: context
        ? contextRecord(context.prev, context.html)
        : !textOnly && prev && prev.state !== "invalid"
          ? { image: imageFingerprint(prev), html: null, missing: true }
          : null,
    };
    // A second version offered in the same reply is a revision of its own,
    // written from the same view, to be previewed and used like the first.
    const extra = reply.more.map((r) => ({
      role: "assistant",
      text: r.text,
      revision: r.revision,
      model,
      contextFrom: first.contextFrom,
      ...(first.mode ? { mode: first.mode } : {}),
      textOnly,
    }));
    job.discussion = [...(job.discussion || []), first, ...extra];
    markDirty();
    // The panel is drawn afresh, so its log never announces what arrives:
    // the status line says it, the start of it at least.
    const said = reply.text.length > 300 ? `${reply.text.slice(0, 300).trimEnd()}…` : reply.text;
    // Moved on to another slide meanwhile: say which one this is about.
    const about = job.id === selectedJobId ? "" : ` (about ${job.name})`;
    setStatus(
      reply.revision
        ? `Claude proposed ${extra.length ? `${extra.length + 1} revisions, from` : "revision"} ${revisionNumber(job, job.discussion.length - 1 - extra.length)}${about}: ${said} Nothing changes until you use it.`
        : `Claude${about}: ${said}`
    );
  } catch (err) {
    discussErrors.set(job.id, err.name === "AbortError" ? "Stopped. Nothing was added." : describeFetchError(err, apiBaseFor(apiKey)));
    setStatus("");
  } finally {
    discussInFlight = null;
    // Whichever slide is open: if it is another, its Send was waiting.
    renderDetail();
  }
}

/** Puts a proposed revision in the description, undoably, to be reviewed. */
function useRevision(jobId, index) {
  const job = jobs.get(jobId);
  const m = job?.discussion?.[index];
  if (!m?.revision) return;
  if (batchRunning) {
    setStatus("Wait for the run to finish before using a revision.");
    return;
  }
  commitPendingEdit();
  job.history.push(snapshotOf(job));
  applyResult(job, m.revision.html);
  Object.assign(job, {
    state: "done",
    edited: false,
    truncated: false,
    approved: false,
    sameAsPrevious: false,
    usedModel: m.model || job.usedModel,
    usage: m.usage || null,
    // A cost without its usage is not kept on a slide (sanitizeSavedUsage),
    // so it is not put there either: it would show, then go on the next save.
    costUsd: m.usage && Number.isFinite(m.costUsd) ? m.costUsd : null,
    costMeasured: !!m.usage && !!m.costMeasured,
    durationMs: null,
    contextFrom: m.contextFrom || null,
  });
  // A transcription asked for with Text only makes the slide one, so a later
  // redo transcribes again; More detail makes it a description again.
  if (typeof m.textOnly === "boolean") job.textOnly = m.textOnly;
  else if (m.mode === "textOnly") job.textOnly = true;
  else if (m.mode === "more") job.textOnly = false;
  // As applied, so "is this one in the description" compares like with like.
  m.revision.html = job.resultHtml;
  showingProposal = null;
  // Settled: the chat closes, and what comes next is reviewing it. Discuss
  // opens the same conversation again, with Undo on the revision used.
  discussOpen = false;
  renderJobState(job);
  updateControls();
  els.detailPane.querySelector(".js-approve")?.focus();
  setStatus(`Revision ${revisionNumber(job, index)} is in the description of ${job.name}. It needs your review.`);
}

function revisionNumber(job, index) {
  return job.discussion.slice(0, index + 1).filter((m) => m.revision).length;
}

function discussMessageEl(job, m, index) {
  const li = document.createElement("li");
  li.className = `discuss-msg ${m.role === "user" ? "from-you" : "from-claude"}`;
  if (m.role === "assistant") {
    const who = document.createElement("span");
    who.className = "discuss-who";
    who.textContent = "Claude";
    li.append(who);
  } else {
    const who = document.createElement("span");
    who.className = "visually-hidden";
    who.textContent = "You: ";
    li.append(who);
  }
  if (!m.revision) {
    const p = document.createElement("p");
    p.textContent = m.text;
    li.append(p);
    return li;
  }
  const n = revisionNumber(job, index);
  const inUse = job.resultHtml === m.revision.html;
  const card = document.createElement("div");
  card.className = `discuss-revision${inUse ? " in-use" : ""}`;
  const p = document.createElement("p");
  p.className = "discuss-revision-note";
  p.textContent = m.text;
  // The suggestion itself, readable where it was made: the revised
  // description in full, drawn as the description is.
  const body = document.createElement("div");
  body.className = "discuss-revision-body result-preview";
  body.setAttribute("role", "group");
  body.setAttribute("aria-label", `Revision ${n}`);
  body.innerHTML = m.revision.html;
  body.hidden = inUse; // in use, it is the description beside
  const bar = document.createElement("div");
  bar.className = "discuss-revision-bar";
  const name = document.createElement("span");
  name.className = "discuss-revision-name";
  name.textContent = inUse ? `Revision ${n} is in the description` : `Revision ${n}`;
  bar.append(name);
  if (Number.isFinite(m.costUsd)) {
    const cost = document.createElement("span");
    cost.className = "discuss-revision-cost";
    cost.textContent = formatUsd(m.costUsd, 3);
    bar.append(cost);
  }
  const spacer = document.createElement("span");
  spacer.className = "spacer";
  bar.append(spacer);
  if (inUse) {
    if (job.history.length > 0) {
      const undo = document.createElement("button");
      undo.type = "button";
      undo.className = "btn btn-outline btn-chip js-discuss-undo";
      undo.textContent = "Undo";
      undo.setAttribute("aria-label", `Undo revision ${n}`);
      undo.dataset.focusKey = `undo-${index}`;
      undo.addEventListener("click", () => undoRevision(job.id));
      bar.append(undo);
    }
  } else {
    const showing = showingProposal && showingProposal.jobId === job.id && showingProposal.index === index ? showingProposal.mode : null;
    const view = (mode, label, name) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `btn btn-outline btn-chip js-discuss-${mode}`;
      btn.setAttribute("aria-pressed", String(showing === mode));
      btn.textContent = label;
      btn.setAttribute("aria-label", name);
      btn.dataset.focusKey = `${mode}-${index}`;
      btn.addEventListener("click", () => {
        // An edit in progress would block the redraw, and the click do nothing.
        commitPendingEdit();
        showingProposal = showing === mode ? null : { jobId: job.id, index, mode };
        renderDetail();
        // The banner is drawn with its words already in it, which a screen
        // reader does not announce: the status line says what changed.
        setStatus(
          showingProposal
            ? mode === "compare"
              ? `Comparing revision ${n} with the description. Nothing has changed yet.`
              : `Previewing revision ${n} in the description's place. Nothing has changed yet.`
            : "Back to the description."
        );
      });
      return btn;
    };
    const show = view("compare", "Compare", `Compare revision ${n} with the description`);
    const look = view("preview", "Preview", `Preview revision ${n} in place of the description`);
    const use = document.createElement("button");
    use.type = "button";
    use.className = "btn btn-outline btn-chip btn-use js-discuss-use";
    use.textContent = "Use this";
    use.setAttribute("aria-label", `Use revision ${n}`);
    use.dataset.focusKey = `use-${index}`;
    use.disabled = batchRunning;
    use.addEventListener("click", () => useRevision(job.id, index));
    bar.append(look, show, use);
  }
  card.append(p, body, bar);
  li.append(card);
  return li;
}

/** Fills the panel in a freshly cloned detail pane. */
function renderDiscussion(job, frag) {
  const q = (sel) => frag.querySelector(sel);
  q(".js-discuss").hidden = false;
  const sees = q(".js-discuss-sees");
  sees.textContent = discussSees(job);
  sees.hidden = !discussSeesOpen;
  const seesToggle = q(".js-discuss-sees-toggle");
  seesToggle.setAttribute("aria-expanded", String(discussSeesOpen));
  seesToggle.addEventListener("click", () => {
    discussSeesOpen = !discussSeesOpen;
    seesToggle.setAttribute("aria-expanded", String(discussSeesOpen));
    els.detailPane.querySelector(".js-discuss-sees").hidden = !discussSeesOpen;
  });
  const log = q(".js-discuss-log");
  const messages = job.discussion || [];
  messages.forEach((m, i) => log.append(discussMessageEl(job, m, i)));
  const busy = discussInFlight && discussInFlight.jobId === job.id;
  if (busy) {
    const li = document.createElement("li");
    li.className = "discuss-note";
    li.textContent = "Claude is replying… ";
    const stop = document.createElement("button");
    stop.type = "button";
    stop.className = "btn btn-text js-discuss-stop";
    stop.textContent = "Stop";
    stop.addEventListener("click", () => discussInFlight?.controller.abort());
    li.append(stop);
    log.append(li);
  }
  const last = messages[messages.length - 1];
  // Kept in memory only: after a reload, or opened from the shared folder,
  // a message still waiting has no reason recorded, but it can still be
  // asked again, or the next message would be sent merged into it.
  const error =
    discussErrors.get(job.id) ||
    (last && last.role === "user" && !busy ? "the page was closed or reloaded before it came." : null);
  if (error && !busy) {
    const li = document.createElement("li");
    li.className = "discuss-error";
    if (discussErrors.has(job.id)) li.setAttribute("role", "alert");
    li.textContent = `No reply: ${error} `;
    if (last && last.role === "user") {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "btn btn-outline btn-chip js-discuss-retry";
      retry.textContent = "Try again";
      retry.disabled = !!discussInFlight || batchRunning;
      retry.addEventListener("click", () => requestDiscussionReply(job));
      li.append(retry);
    }
    log.append(li);
  }

  // Nothing said yet: no empty space waiting for it, just the message box.
  log.hidden = log.children.length === 0;

  const input = q(".js-discuss-input");
  input.value = discussDrafts.get(job.id) || "";
  input.addEventListener("input", () => discussDrafts.set(job.id, input.value));
  const send = () => sendDiscussion(job.id, input.value);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });
  const blocked = !!discussInFlight || batchRunning;
  // Send waits, and says what for: a reply coming about another slide, or
  // a run in progress.
  const elsewhere = discussInFlight && discussInFlight.jobId !== job.id ? jobs.get(discussInFlight.jobId) : null;
  const waitingFor = elsewhere
    ? `Claude is replying about ${elsewhere.name}; you can send once it has.`
    : batchRunning
      ? "Send once the run has finished."
      : "";
  const sendBtn = q(".js-discuss-send");
  sendBtn.disabled = blocked;
  sendBtn.addEventListener("click", send);
  frag.querySelectorAll(".js-discuss-quick").forEach((b) => {
    b.disabled = blocked;
    // As the refine row: no Shorter for a transcription.
    if (b.classList.contains("js-discuss-shorter")) b.hidden = !!job.textOnly;
    b.addEventListener("click", () => sendDiscussion(job.id, b.dataset.ask, b.dataset.mode));
  });
  q(".js-discuss-close").addEventListener("click", () => {
    commitPendingEdit();
    discussOpen = false;
    showingProposal = null;
    renderDetail();
    els.detailPane.querySelector(".js-discuss-toggle")?.focus();
  });
  // Which model answers: the one that wrote the description to begin with,
  // and a stronger one a click away, as Redo with a stronger model is.
  const picker = q(".js-discuss-model");
  for (const id of MODEL_LADDER) {
    const option = document.createElement("option");
    option.value = id;
    option.textContent = MODEL_SHORT_NAMES[id] || id;
    picker.append(option);
  }
  const current = discussModel(job);
  if (!MODEL_LADDER.includes(current)) {
    const option = document.createElement("option");
    option.value = current;
    option.textContent = current;
    picker.append(option);
  }
  picker.value = current;
  picker.disabled = blocked;
  picker.addEventListener("change", () => {
    discussModelChoice.set(job.id, picker.value);
    renderDetail();
  });
  const spent = messages.reduce((sum, m) => sum + (Number.isFinite(m.costUsd) ? m.costUsd : 0), 0);
  const modelName = MODEL_SHORT_NAMES[discussModel(job)] || discussModel(job);
  q(".js-discuss-foot").textContent =
    waitingFor || `${spent > 0 ? `This discussion so far ${formatUsd(spent, 3)} · ` : ""}Enter sends, Shift+Enter adds a line`;
}

/**
 * The description with a revision's changes marked in it: words taken out
 * struck through, words put in underlined. Worked out word by word on the
 * markup, keeping the revision's tags. Null where it cannot be marked
 * cleanly (equations, or a description too long to compare quickly).
 */
function diffHtml(oldHtml, newHtml) {
  if (/<math/i.test(oldHtml) || /<math/i.test(newHtml)) return null;
  // Tags, entities, words, spaces, and each mark of punctuation on its own,
  // so "box." becoming "box, which…" marks the full stop, not the word.
  const tokens = (html) => html.match(/<[^>]+>|&[#\w]+;|[\p{L}\p{N}\p{M}'’-]+|\s+|[^<\s]/gu) || [];
  const a = tokens(oldHtml);
  const b = tokens(newHtml);
  const n = a.length;
  const m = b.length;
  if (n * m > 4000000) return null;
  // Longest common subsequence, from the end.
  const width = m + 1;
  const table = new Uint16Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        a[i] === b[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  // Word by word first…
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ k: "same", t: a[i] });
      i += 1;
      j += 1;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      ops.push({ k: "del", t: a[i++] });
    } else {
      ops.push({ k: "ins", t: b[j++] });
    }
  }
  while (i < n) ops.push({ k: "del", t: a[i++] });
  while (j < m) ops.push({ k: "ins", t: b[j++] });

  // …then as a reader would want it: a rewritten passage reads as the old
  // passage struck through and the new one after it, not the two spliced
  // together around the "the"s and "and"s they share. A short run of shared
  // words between two changes is folded into one change when the changes
  // around it are bigger than it is.
  const words = (tokens) => tokens.filter((t) => /[\p{L}\p{N}]/u.test(t) && !t.startsWith("<")).length;
  const items = [];
  for (const op of ops) {
    const kind = op.k === "same" ? "same" : "change";
    let last = items[items.length - 1];
    if (!last || last.kind !== kind) items.push((last = { kind, same: [], del: [], ins: [] }));
    if (op.k === "same") last.same.push(op.t);
    else last[op.k].push(op.t);
  }
  for (let k = 1; k < items.length - 1; k += 1) {
    const [before, gap, after] = [items[k - 1], items[k], items[k + 1]];
    if (gap.kind !== "same" || before.kind !== "change" || after.kind !== "change") continue;
    if (gap.same.some((t) => t.startsWith("<"))) continue; // never across a tag
    const gapWords = words(gap.same);
    const larger = Math.max(words(before.del) + words(before.ins), words(after.del) + words(after.ins));
    if (gapWords > 3 || gapWords >= larger) continue;
    before.del.push(...gap.same, ...after.del);
    before.ins.push(...gap.same, ...after.ins);
    items.splice(k, 2);
    k -= 1;
  }

  const out = [];
  const wrap = (kind, tokens) => {
    let text = "";
    const flush = () => {
      if (text.trim()) out.push(`<${kind}>${text}</${kind}>`);
      else if (kind === "ins") out.push(text); // a removed space just goes
      text = "";
    };
    for (const t of tokens) {
      if (t.startsWith("<")) {
        flush();
        if (kind === "ins") out.push(t); // the revision's structure; a removed tag goes
      } else {
        text += t;
      }
    }
    flush();
  };
  for (const item of items) {
    if (item.kind === "same") out.push(...item.same);
    else {
      wrap("del", item.del);
      wrap("ins", item.ins);
    }
  }
  return out.join("");
}

function retryDelay(attempt, retryAfterSeconds) {
  if (!Number.isNaN(retryAfterSeconds) && retryAfterSeconds > 0) {
    return Math.min(retryAfterSeconds * 1000, RETRY_MAX_DELAY_MS);
  }
  const exponential = RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
  const jitter = Math.random() * 250;
  return Math.min(exponential + jitter, RETRY_MAX_DELAY_MS);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

function applyResult(job, rawHtml) {
  const fragment = sanitizeHtmlFragment(rawHtml);
  const holder = document.createElement("div");
  holder.appendChild(fragment.cloneNode(true));
  // The model has now written this slide, so it is no longer a hand-written
  // one — this is the only place a model result becomes the description, so
  // it is the only place the flag has to be cleared.
  job.authored = false;
  job.priorState = null;
  job.resultHtml = holder.innerHTML;
  job.resultText = domFragmentToText(fragment);
  job.mathWarning = rawMathIsWellFormed(rawHtml)
    ? null
    : "The equation markup in this description came back misnested, so it will render scrambled.";
}

// ---------- Capture from video ----------
//
// A second way to get slides in: play a local recording, pause on a slide,
// and hand that frame to the same pipeline an uploaded image goes through.
// The video is read via an object URL and never uploaded or persisted —
// only the frames become jobs.

let videoObjectUrl = null;
let videoStem = "";
let videoCaptureCount = 0;
// Whole seconds already captured from the loaded video. Two grabs in the same
// second are the same frame to the nearest timestamp, and would produce two
// slides with an identical name and an identical "Slide shown at 4:32"
// caption — indistinguishable in the export.
let videoCapturedSeconds = new Set();
let captureInFlight = false;
// { stem, name, cues: [{ start, end, text }] } for the loaded video, or null.
// Session-only, like the video itself — what persists is the per-job excerpt
// attached at capture time.
let videoTranscript = null;

const TRANSCRIPT_WINDOW_SECONDS = 60;
const TRANSCRIPT_EXCERPT_MAX_CHARS = 1800;

/**
 * Parses SRT (and, incidentally, most WebVTT — same timestamp shape, and
 * non-cue blocks like the WEBVTT header simply fail the timecode match and
 * are skipped). Returns [{ start, end, text }] in seconds, sorted. Tolerant
 * by design: a malformed block is dropped, not fatal — a transcript with a
 * few bad cues is still worth having.
 */
function parseSrt(raw) {
  // Hours are optional: WebVTT writes MM:SS.mmm for cues under the hour
  // (ffmpeg's .vtt output does), and requiring them silently dropped every
  // cue in a lecture's first hour while "attaching" the file successfully.
  // Milliseconds optional: some exporters write "00:04:10 --> 00:05:00", and
  // requiring them rejected every cue in the file as "no captions found".
  const TIMECODE =
    /(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?\s*-->\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?/;
  const cues = [];
  // Blocks are separated by blank lines — which editors and some exporters
  // leave a stray space or tab on. Splitting on bare "\n\n" glued every such
  // pair of cues into one, and the second's timing was lost.
  for (const block of raw.replace(/^\uFEFF/, "").replace(/\r/g, "").split(/\n[ \t]*\n+/)) {
    const lines = block.split("\n");
    const timeAt = lines.findIndex((line) => TIMECODE.test(line));
    if (timeAt === -1) continue;
    const m = lines[timeAt].match(TIMECODE);
    const toSeconds = (h, min, s, ms) =>
      Number(h || 0) * 3600 + Number(min) * 60 + Number(s) + Number((ms || "0").padEnd(3, "0")) / 1000;
    const text = lines
      .slice(timeAt + 1)
      .join(" ")
      // Only things shaped like markup: "</i>", "<font …>", "<v Speaker>".
      // A bare /<[^>]*>/ also matched "< 5, then y >" and gutted exactly the
      // inequality-laden captions a STEM lecture produces.
      .replace(/<\/?[a-zA-Z][^<>]*>/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;
    cues.push({
      start: toSeconds(m[1], m[2], m[3], m[4]),
      end: toSeconds(m[5], m[6], m[7], m[8]),
      text,
    });
  }
  return cues.sort((a, b) => a.start - b.start);
}

/**
 * The transcript within a minute either side of a moment — what the
 * lecturer was saying while this slide was up. Trimmed from the edges when
 * over budget, so what survives is what was said closest to the moment.
 */
function excerptFromCues(cues, seconds) {
  let picked = cues.filter(
    (cue) =>
      cue.end >= seconds - TRANSCRIPT_WINDOW_SECONDS &&
      cue.start <= seconds + TRANSCRIPT_WINDOW_SECONDS
  );
  const total = () => picked.reduce((n, cue) => n + cue.text.length + 1, 0);
  while (picked.length > 1 && total() > TRANSCRIPT_EXCERPT_MAX_CHARS) {
    const first = picked[0];
    const last = picked[picked.length - 1];
    if (seconds - first.end >= last.start - seconds) picked.shift();
    else picked.pop();
  }
  const text = picked.map((cue) => cue.text).join(" ");
  return text ? text.slice(0, TRANSCRIPT_EXCERPT_MAX_CHARS) : null;
}

/** The excerpt against the video dialog's own loaded transcript. */
function transcriptExcerpt(seconds) {
  return videoTranscript ? excerptFromCues(videoTranscript.cues, seconds) : null;
}

// ---------- Transcripts dropped into the workspace ----------
//
// The other way a transcript gets in: dropped or picked alongside uploaded
// images. Pairing is by name — "Lecture_3.srt" belongs to images named
// "Lecture_3_HH-MM-SS.*", the exact convention the video capture writes.
// Session-only like the dialog's transcript; what persists is the per-job
// excerpt (and timestamp) stamped onto matching jobs.

// normalized stem -> entry, with one entry shared by every stem it answers
// for. entry: { id, name, cues, stems, baseStem, attached: Set<jobId> } —
// `attached` is the record of which slides THIS transcript stamped, so the
// rail can say what it matched and Detach knows what it owns.
const workspaceTranscripts = new Map();

/** Each loaded transcript once, in the order they were added. */
function transcriptEntries() {
  return [...new Set(workspaceTranscripts.values())];
}

/**
 * "Lecture_3_00-04-32.jpg" -> { prefix: "Lecture_3", seconds: 272, position: null },
 * or null for a name without a timestamp. The first of nameReadings() — see
 * there for why a name can have more than one.
 */
function timestampFromName(name) {
  return nameReadings(name)[0] || null;
}

/**
 * Every way a slide's file name can be read as "this video, at this moment",
 * most likely first. Each reading is { prefix, seconds, position }.
 *
 * Three shapes. The first is our own capture convention; the other two are
 * what the video team's exporter writes, and both carry the slide's position
 * in the video as well as its time:
 *
 *   Lecture_3_00-04-32                       video, then HH-MM-SS
 *   UCE_0004_M3_V3_S5_Selin_0001_00-00-01    video, position, then the time
 *   UCE_0004_M3_V3_S5_Selin_00-00-01-03      video, the time, then position
 *
 * Before these were understood, the third read as 1:03 into a video called
 * "…_Selin_00" — a wrong time that went into the export as "Visual in video
 * at 1:03" — and the second as the right time in a video called
 * "…_Selin__0001". Neither matched its transcript.
 *
 * More than one reading because a name alone cannot always say where the
 * video name stops. "Lecture_2024_00-04-32" is either the 2024th slide of
 * "Lecture" or a slide of "Lecture_2024". Returning both lets a loaded
 * transcript settle it (see readingForStems): whichever reading names a
 * transcript that exists is the right one. Only with no transcript loaded
 * does the order here decide, and then only the video name is in question —
 * the time is the same in every reading.
 */
function nameReadings(name) {
  const stem = name.replace(/\.[^.]+$/, "");
  // A browser's duplicate-download suffix ("… (1).png") or macOS's " copy"
  // after the stamp must not hide it — the file is the same frame.
  const DUP = String.raw`(?:\s*\(\d+\)|[ _-]copy(?:\s*\d+)?)?$`;
  const readings = [];
  const add = (prefix, hh, mm, ss, position) => {
    // GNOME's "Screenshot from 2026-08-20 14-30-05.png" is a date and a
    // clock, not a lecture and an offset into it — and it would otherwise
    // become a frame fourteen and a half hours into a video called
    // "Screenshot from 2026-08-20". A prefix that ends in a date is a
    // screenshot. An empty prefix is no video at all.
    if (/\d{4}-\d{2}-\d{2}\s*$/.test(prefix) || !prefix.replace(/[\s_-]+$/, "")) return;
    // Range-checked: a real timestamp never says 12-99-99.
    if (Number(mm) > 59 || Number(ss) > 59) return;
    const seconds = Number(hh) * 3600 + Number(mm) * 60 + Number(ss);
    if (readings.some((r) => r.prefix === prefix && r.seconds === seconds)) return;
    readings.push({ prefix, seconds, position: position == null ? null : Number(position) });
  };

  // Time, then position: "…_Selin_00-00-01-03". Four hyphen-joined groups
  // after an UNDERSCORE. The underscore is what keeps a hand-named
  // "Splitting-Cells-00-02-23" out of this reading — a name written with
  // hyphens throughout puts a hyphen before its stamp too.
  let m = stem.match(new RegExp(String.raw`_(\d{2})-(\d{2})-(\d{2})-(\d{1,4})` + DUP, "i"));
  if (m) add(stem.slice(0, m.index), m[1], m[2], m[3], m[4]);

  // Position, then time: "…_Selin_0001_00-00-01", and "…_Selin__0001_…"
  // with a doubled underscore, which the exporter also writes. A position
  // starts with a 0, as the exporter pads it: that keeps a year
  // ("Lecture_2024_…") or a lecture number from being read as one.
  m = stem.match(new RegExp(String.raw`_+(0\d{2,4})_(\d{2})-(\d{2})-(\d{2})` + DUP, "i"));
  if (m) add(stem.slice(0, m.index), m[2], m[3], m[4], m[1]);

  // Our own capture convention, "Lecture_3_00-04-32". Underscore OR hyphen
  // before the stamp: capture writes "_", but a person naming files by hand
  // in a name that already uses hyphens ("Splitting-Cells-00-02-23") will
  // not switch separators for us. Always offered, last, so that any of the
  // readings above can still be overruled by a transcript that names it.
  m = stem.match(new RegExp(String.raw`[_-](\d{2})-(\d{2})-(\d{2})` + DUP, "i"));
  if (m) add(stem.slice(0, m.index), m[1], m[2], m[3], null);

  return readings;
}

/**
 * The reading of a slide's name that pairs it with one of these transcript
 * stems (already stemKey'd), or null. This is what decides where a name like
 * "Lecture_2024_00-04-32" splits: by the transcript actually loaded.
 */
function readingForStems(name, stemKeys) {
  return nameReadings(name).find((r) => stemKeys.has(stemKey(normalizeStem(r.prefix)))) || null;
}

function isTranscriptFile(file) {
  return /\.(srt|vtt)$/i.test(file.name);
}

/**
 * The stems a transcript file can pair under. Besides the literal stem,
 * subtitle tooling commonly writes a language-tagged name beside the video —
 * "Lecture_3.en.srt", the convention VLC and yt-dlp use — so a trailing
 * language code offers the base name as a second candidate.
 */
function transcriptStemCandidates(fileName) {
  const stem = safeVideoStem(fileName);
  const out = [stem];
  const push = (s) => {
    if (s && !out.includes(s)) out.push(s);
  };
  // "Lecture_3.en.srt" — VLC's and yt-dlp's language tag — and the same tag
  // after a hyphen or underscore ("…_v1-en.srt"), which caption exporters
  // also write. Only ever an EXTRA candidate, so a name that happens to end
  // in two letters loses nothing.
  push(stem.replace(/[._-][a-z]{2,3}(?:-[a-z]{2,4})?$/i, ""));
  // "Lecture_3_HH-MM-SS.srt" — our own placeholder, copied into the name
  // by someone doing what the message appeared to say. Meet them there.
  for (const s of [...out]) push(s.replace(/[_-]HH-MM-SS$/i, ""));
  // "Lecture_3-00-02-23.srt" — named after a captured frame rather than
  // after the lecture. The frame's own stem is the lecture.
  for (const s of [...out]) {
    const stamp = timestampFromName(`${s}.x`);
    if (stamp) push(normalizeStem(stamp.prefix));
  }
  return out;
}

/**
 * Parses and stores a transcript dropped into the workspace, then walks the
 * existing batch attaching context to any job it pairs with — so the order
 * you drop things in doesn't matter, and a batch captured earlier from the
 * video dialog can pick its transcript up after the fact.
 */
async function registerWorkspaceTranscript(file) {
  let cues = [];
  try {
    cues = parseSrt(await file.text());
  } catch (err) {
    cues = [];
  }
  if (cues.length === 0) return `No captions found in "${file.name}" — is it a valid .srt file?`;

  // Registered under every stem it can pair as — "Lecture_3.en.srt" answers
  // for both "Lecture_3.en" and "Lecture_3". The base name is what images
  // are actually named after, so it leads in messages.
  const candidates = transcriptStemCandidates(file.name);
  const stems = new Set(candidates.map(stemKey));
  const baseStem = candidates[candidates.length - 1];
  // One transcript per lecture: a file for the same stem — the same file
  // dropped again, or a renamed copy — replaces the earlier one, keeping its
  // record of which slides it stamped so Detach still knows what it owns.
  const previous = transcriptEntries().find((e) => e.stems.some((s) => stems.has(stemKey(s))));
  if (previous) {
    for (const [key, value] of workspaceTranscripts) if (value === previous) workspaceTranscripts.delete(key);
  }
  const entry = {
    id: previous ? previous.id : `transcript-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: file.name,
    cues,
    stems: candidates,
    baseStem,
    attached: previous ? previous.attached : new Set(),
  };
  for (const c of candidates) workspaceTranscripts.set(stemKey(c), entry);

  let attached = 0;
  for (const job of jobs.values()) {
    // Which moment of THIS transcript the slide is at, or null if it is not
    // one of its slides. A slide already pinned to this video keeps its
    // recorded time. Otherwise its name decides — every reading of it, so
    // a slide added before its transcript, whose name split the wrong way
    // with nothing loaded to settle it, is read again now that there is.
    const pinned = Number.isFinite(job.captureSeconds) && stems.has(stemKey(job.videoName));
    const reading = pinned ? null : readingForStems(job.name, stems);
    if (!pinned && !reading) continue;
    const seconds = pinned ? job.captureSeconds : reading.seconds;
    if (job.transcriptContext) {
      // The slide already carries context for this recording — from this
      // same file before a reload (the list of files does not survive one,
      // the excerpts do), or from the video dialog's transcript. Claim it
      // rather than report it as "already had context": the slide then
      // names this file and Detach reaches it. The excerpt is left alone.
      entry.attached.add(job.id);
      attached += 1;
      continue;
    }
    job.captureSeconds = seconds;
    if (reading) {
      // The reading that named this transcript is now the slide's identity,
      // replacing whatever the name guessed with nothing loaded to check it.
      job.videoName = normalizeStem(reading.prefix);
      job.slidePosition = reading.position;
    }
    if (!job.videoName) job.videoName = baseStem;
    job.transcriptContext = excerptFromCues(cues, seconds);
    if (job.transcriptContext) {
      entry.attached.add(job.id);
      attached += 1;
    }
  }
  if (attached > 0) markDirty();
  // The rail lists loaded transcripts — a dropped file that only ever
  // announced itself in a status line, then vanished, looked like nothing
  // had happened.
  renderRail();

  // The entry, not a message: the rail is where a loaded transcript shows.
  // A parse failure returns a string instead, which the caller reports.
  return entry;
}

function setTranscriptHint(message) {
  els.transcriptHint.textContent = message;
}

function clearTranscript() {
  videoTranscript = null;
  els.transcriptInput.value = "";
  // Kept to one short line: this hint shares a row with the video picker,
  // and a wrapping hint grows the dialog's fixed chrome, which the video's
  // height budget in style.css is measured against.
  setTranscriptHint("Optional — named like the video.");
}
// The crop region, as fractions of the video's own width/height (0..1), so
// it stays pinned to the same picture region however the dialog is sized.
// null = no crop; captures take the full frame.
let videoCropRegion = null;
let videoCropDraft = null; // {startX, startY} in fractions, while dragging

/** "4:32", or "1:04:32" once the hour matters. For people to read. */
function formatClock(totalSeconds) {
  // A video with no declared length reports Infinity, which would otherwise
  // render as "Infinity:NaN:NaN".
  if (!Number.isFinite(totalSeconds)) return "0:00";
  const s = Math.max(0, Math.floor(totalSeconds || 0));
  const hours = Math.floor(s / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const seconds = s % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

/** "00-04-32". Always padded, always hyphens — a colon is illegal in a
 *  Windows filename and would break extracting the exported zip. */
function formatStampForName(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds || 0));
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(Math.floor(s / 3600))}-${pad(Math.floor((s % 3600) / 60))}-${pad(s % 60)}`;
}

/**
 * Normalises the video's filename into a filename-safe stem at capture time,
 * so the name shown in the rail is byte-for-byte the name that ends up in
 * the zip and in the /static/ reference. Characters like "#" are stripped
 * rather than escaped: the zip entry would survive them, but Studio
 * truncates the URL at the fragment and the image silently 404s.
 */
/** The cleaning half alone, for strings that are already extension-less —
 *  an image name's prefix may legitimately contain a dot ("Lecture.v2"),
 *  which extension-stripping would eat. */
function normalizeStem(stem) {
  const cleaned = stem
    .replace(/\s+/g, "_")
    .replace(/[^a-zA-Z0-9._-]+/g, "")
    .replace(/^[-_.]+|[-_.]+$/g, "");
  return cleaned || "video";
}

function safeVideoStem(fileName) {
  return normalizeStem(fileName.replace(/\.[^.]+$/, ""));
}

/** The key two stems are compared under. Case is dropped: "lecture_3.srt"
 *  and "Lecture_3_00-04-32.png" are the same lecture to anyone naming files
 *  by hand, and refusing the pair over a capital letter reads as broken. */
function stemKey(stem) {
  return String(stem || "").toLowerCase();
}

// The two lines are alternatives, not companions: leaving the last success
// message under a failure reads as a contradiction ("Captured the frame at
// 0:00" directly beneath "You already captured the frame at 0:00"), and the
// pair together take enough height to push the whole lot out of a short
// window. Whichever fires last is the one that is true.
function setVideoError(message) {
  els.videoError.textContent = message;
  els.videoError.hidden = !message;
  if (message) els.videoStatus.textContent = "";
}

function setVideoStatus(message) {
  els.videoStatus.textContent = message;
  if (message) {
    els.videoError.textContent = "";
    els.videoError.hidden = true;
  }
}

function updateVideoTime() {
  const video = els.videoEl;
  // Never while the field has focus: the readout doubles as the jump-to-time
  // input, and playback ticks several times a second — it would eat what is
  // being typed, character by character.
  if (document.activeElement !== els.videoTimeInput) {
    els.videoTimeInput.value = formatClock(video.currentTime);
  }
  if (Number.isFinite(video.duration)) els.videoScrub.value = String(video.currentTime);
}

/**
 * Seconds from a typed time, or null. Accepts what someone reading a
 * timestamp off a transcript or a slide deck would actually type: 272,
 * 4:32, 1:04:32, and any of those with decimal seconds. Minutes and seconds
 * must be in range so that 4:75 is a typo rather than 5:15.
 */
function parseClock(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  const parts = raw.split(":");
  if (parts.length > 3) return null;
  const nums = parts.map((p) => (/^\d*\.?\d+$/.test(p.trim()) ? Number(p.trim()) : NaN));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  // Only the last part may carry a fraction; the others are whole units.
  if (nums.slice(0, -1).some((n) => !Number.isInteger(n))) return null;
  if (parts.length > 1 && nums.slice(1).some((n) => n >= 60)) return null;
  const [h, m, s] = [0, 0, 0].map((_, i) => nums[nums.length - 3 + i] || 0);
  return parts.length === 1 ? nums[0] : h * 3600 + m * 60 + s;
}

/** Jump to whatever is typed in the time field. */
function seekToTypedTime() {
  const video = els.videoEl;
  const seconds = parseClock(els.videoTimeInput.value);
  if (seconds === null) {
    setVideoError("That time could not be read — try 4:32, 1:04:32, or a number of seconds.");
    els.videoTimeInput.value = formatClock(video.currentTime);
    return;
  }
  setVideoError("");
  // A file with no duration cannot be clamped against one; the media element
  // refuses a seek past the end on its own.
  const end = Number.isFinite(video.duration) ? video.duration : Infinity;
  const target = Math.max(0, Math.min(seconds, end));
  video.currentTime = target;
  els.videoTimeInput.value = formatClock(target);
  if (target !== seconds) {
    setVideoStatus(`${formatClock(seconds)} is past the end — moved to ${formatClock(target)}.`);
  } else {
    setVideoStatus(`Moved to ${formatClock(target)}.`);
  }
}

/**
 * These icons are <svg>, and `hidden` is an HTMLElement property that
 * SVGElement does not reflect — assigning el.hidden on one sets a plain JS
 * property, leaves the attribute alone, and changes nothing on screen.
 * toggleAttribute works on any element, which is what the [hidden] rule in
 * the UA stylesheet actually keys off.
 */
function showIcon(el, visible) {
  el.toggleAttribute("hidden", !visible);
}

function updatePlayPauseIcon() {
  const playing = !els.videoEl.paused && !els.videoEl.ended;
  showIcon(els.videoPlayIcon, !playing);
  showIcon(els.videoPauseIcon, playing);
  els.videoPlayPause.setAttribute("aria-label", playing ? "Pause" : "Play");
}

/** Silent covers both routes to it — the mute toggle and a volume dragged
 *  to zero — so the icon never claims sound is playing when it is not. */
function updateVolumeUi() {
  const silent = els.videoEl.muted || els.videoEl.volume === 0;
  showIcon(els.videoSoundOnIcon, !silent);
  showIcon(els.videoSoundOffIcon, silent);
  els.videoMute.setAttribute("aria-label", silent ? "Unmute" : "Mute");
  els.videoMute.setAttribute("aria-pressed", silent ? "true" : "false");
}

function releaseVideo() {
  const video = els.videoEl;
  video.pause();
  video.removeAttribute("src");
  // Without the reload the element keeps decoding and holds the file handle
  // open even after the src is gone.
  video.load();
  if (videoObjectUrl) {
    URL.revokeObjectURL(videoObjectUrl);
    videoObjectUrl = null;
  }
}

function loadVideoFile(file) {
  setVideoError("");
  releaseVideo();
  videoStem = safeVideoStem(file.name);
  videoCaptureCount = 0;
  videoCapturedSeconds = new Set();
  // A different recording almost certainly has a different layout, so a
  // remembered region would silently crop the wrong part of it.
  setCropMode(false);
  els.videoFileName.textContent = file.name;
  els.videoInputLabel.textContent = "Change video";
  els.transcriptBtn.hidden = false;
  els.transcriptHint.hidden = false;
  // A transcript belongs to one recording; keep it only if its name still
  // matches the video that just loaded.
  if (videoTranscript && !videoTranscript.candidates.includes(stemKey(videoStem))) clearTranscript();

  videoObjectUrl = URL.createObjectURL(file);
  els.videoEl.src = videoObjectUrl;
  els.videoStage.hidden = false;
  setVideoStatus("Loading video…");
}

/**
 * Resolves once the video is actually showing the frame for its current
 * position. Without this, capturing straight after a scrub reads the pixels
 * of the frame still on screen while currentTime already reports the new
 * position — a correctly-named file containing the wrong slide, which is
 * far worse than an obvious failure. Falls through after a moment rather
 * than hanging if the events never arrive.
 */
function whenFrameReady(video) {
  const isReady = () => !video.seeking && video.readyState >= 2; // HAVE_CURRENT_DATA
  if (isReady()) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      video.removeEventListener("seeked", finish);
      video.removeEventListener("loadeddata", finish);
      clearTimeout(timer);
      // Reports whether the frame really did settle. Resolving true on the
      // timeout would hand back exactly the mislabelled capture this exists
      // to prevent, so a slow seek is refused rather than guessed at.
      resolve(isReady());
    };
    const timer = setTimeout(finish, 2000);
    video.addEventListener("seeked", finish);
    video.addEventListener("loadeddata", finish);
  });
}

// ----- Crop: capture a region of the frame instead of all of it -----
//
// For recordings where the slide shares the frame with a webcam strip, a
// player border, or pillarboxing. The region is set once by dragging on the
// paused (or playing) video and then applies to every capture until cleared,
// since the slide area of a lecture recording stays put for the whole video.

function setCropRegion(region) {
  videoCropRegion = region;
  if (region) {
    els.videoCropRect.style.left = `${region.x * 100}%`;
    els.videoCropRect.style.top = `${region.y * 100}%`;
    els.videoCropRect.style.width = `${region.w * 100}%`;
    els.videoCropRect.style.height = `${region.h * 100}%`;
  }
  els.videoCropRect.hidden = !region;
}

function cropModeOn() {
  return els.videoCropBtn.getAttribute("aria-pressed") === "true";
}

function setCropMode(on) {
  els.videoCropBtn.setAttribute("aria-pressed", on ? "true" : "false");
  els.videoCropOverlay.hidden = !on;
  if (!on) {
    setCropRegion(null);
    videoCropDraft = null;
  }
}

/** Pointer position as fractions of the video box, clamped to it. */
function cropPointFromEvent(e) {
  const rect = els.videoCropOverlay.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  return {
    x: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
    y: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
  };
}

function cropRegionFromDraft(point) {
  const x = Math.min(videoCropDraft.startX, point.x);
  const y = Math.min(videoCropDraft.startY, point.y);
  return {
    x,
    y,
    w: Math.abs(point.x - videoCropDraft.startX),
    h: Math.abs(point.y - videoCropDraft.startY),
  };
}

/**
 * Draws the frame currently on screen into a canvas and hands it to addFiles
 * as an ordinary File, so nothing downstream needs to know it came from a
 * video. Honors the crop region when one is set. Capped at MAX_IMAGE_EDGE
 * rather than the video's native size — see CAPTURE_JPEG_QUALITY for why
 * that one choice halves what autosave writes.
 */
function captureCurrentFrame() {
  const video = els.videoEl;
  // readyState too, not just the dimensions: those are set at HAVE_METADATA,
  // before there are any pixels to draw.
  if (!video.videoWidth || !video.videoHeight || video.readyState < 2) {
    setVideoError("The video has not loaded a frame yet.");
    return null;
  }

  // Source rectangle: the crop region mapped onto the video's real pixels,
  // or the whole frame. Rounded once, here, so the canvas and drawImage
  // agree exactly.
  const region = videoCropRegion || { x: 0, y: 0, w: 1, h: 1 };
  const sx = Math.round(region.x * video.videoWidth);
  const sy = Math.round(region.y * video.videoHeight);
  const sw = Math.max(1, Math.round(region.w * video.videoWidth));
  const sh = Math.max(1, Math.round(region.h * video.videoHeight));

  const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(sw, sh));
  const width = Math.max(1, Math.round(sw * scale));
  const height = Math.max(1, Math.round(sh * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d").drawImage(video, sx, sy, sw, sh, 0, 0, width, height);

  return {
    dataUrl: canvas.toDataURL("image/jpeg", CAPTURE_JPEG_QUALITY),
    seconds: Math.floor(video.currentTime),
    cropped: !!videoCropRegion,
  };
}

function dataUrlToFile(dataUrl, name, type) {
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  return new File([base64ToBytes(base64)], name, { type });
}

/** runMode: null = just capture; "describe" or "ocr" = capture and start
 *  that run immediately (the same modes describeSingleJob takes). */
async function captureFrame(runMode) {
  // Both awaits below yield to the event loop, so without this a quick
  // double-click runs two captures concurrently — each passing the
  // already-captured check before the other records its second.
  if (captureInFlight) return;
  captureInFlight = true;
  try {
    await runCapture(runMode);
  } finally {
    captureInFlight = false;
  }
}

/**
 * The slide already in the batch for this second of this recording, if any —
 * captured in this dialog session, an earlier one, before a reload, or
 * uploaded under the capture naming convention. Only a capture from this
 * session still carries cropKey; without it the slide's pixels are unknown
 * here, so the caller can find it but must not reuse it in place of a fresh
 * capture. An uploaded frame is matched on purpose: letting a second slide
 * in for the same moment gives the export two identical captions.
 */
function jobAtCapture(seconds) {
  return jobList().find((job) => job.videoName === videoStem && job.captureSeconds === seconds);
}

/** Identifies the pixels a capture would produce, beyond its timestamp: the
 *  same moment cropped differently is a different picture. Rounded, because a
 *  region is stored as floats and re-deriving it can differ in the last bit. */
function cropKeyOf(region) {
  if (!region) return "full";
  const n = (v) => Math.round(v * 1000);
  return `${n(region.x)},${n(region.y)},${n(region.w)},${n(region.h)}`;
}

async function runCapture(runMode) {
  setVideoError("");

  // Ask for the key BEFORE spending the capture. Capturing first and failing
  // afterwards left the frame in the batch and the second recorded, so the
  // obvious retry — clicking the same button again once the key was in —
  // answered "you already captured the frame at 3:25" and did nothing.
  // describeSingleJob reports this on the page's error line, which showModal()
  // has made inert, so say it in here too.
  if (runMode && !els.apiKey.value.trim()) {
    setVideoError(NO_KEY_ERROR);
    openSettings();
    return;
  }

  // Settle any in-flight seek first, so the pixels and the timestamp that
  // names them describe the same moment.
  const ready = await whenFrameReady(els.videoEl);
  if (!ready) {
    setVideoError("The video is still seeking — give it a moment and capture again.");
    return;
  }

  const frame = captureCurrentFrame();
  if (!frame) return;

  // The batch is the source of truth for "already captured", not this dialog
  // session: videoCapturedSeconds resets on every video load, so closing the
  // dialog and choosing the same file again used to let the same second in
  // twice — two jobs with the same name and an identical "Slide in video
  // at 4:32" caption in the export.
  const existing = jobAtCapture(frame.seconds);
  if (videoCapturedSeconds.has(frame.seconds) || existing) {
    const clock = formatClock(frame.seconds);

    // "Capture & describe" on a second that is already captured used to
    // dead-end here. That is precisely the state a failed describe leaves
    // behind — the frame is in the batch, the description is not — so the
    // button that would fix it refused to. When only the description is
    // missing, run the slide that is already there.
    if (runMode && existing) {
      // Reuse is only honest when the slide already there holds the pixels the
      // user is asking about. Set up a crop and ask for a description of a
      // second captured full-frame and this would have described the whole
      // board while reporting success — the crop silently ignored.
      if (typeof existing.cropKey !== "string") {
        // Uploaded, or restored from a save (which does not keep cropKey) —
        // so whether it holds the whole frame or a region is unknowable
        // here. Guessing "full frame" would describe a cropped image while
        // reporting success, the very thing the check below exists to
        // prevent.
        setVideoError(
          `A slide for ${clock} is already in the batch — uploaded, or captured before this page was ` +
            `reloaded — so its crop can't be checked here. Describe it from the rail, or remove it ` +
            `to capture this moment afresh.`
        );
      } else if (existing.cropKey !== cropKeyOf(videoCropRegion)) {
        setVideoError(
          `The frame at ${clock} is already captured, but with a different crop. ` +
            `Match the crop it was taken with, or capture a different moment.`
        );
      } else if (existing.state === "done") {
        setVideoError(`The frame at ${clock} is already captured and described — it's in the rail.`);
      } else if (batchRunning || existing.state === "describing") {
        setVideoError(`The frame at ${clock} is already captured and a description is running.`);
      } else if (!existing.base64) {
        setVideoError(`The frame at ${clock} is captured but still decoding — try again in a moment.`);
      } else {
        selectJob(existing.id);
        setVideoStatus(`Already captured ${clock} — describing that slide now.`);
        describeSingleJob(existing.id, runMode);
      }
      return;
    }

    setVideoError(
      `A slide for ${clock} is already in the batch — remove it from the rail if you want to capture ` +
        `this moment again.`
    );
    return;
  }

  const name = `${videoStem}_${formatStampForName(frame.seconds)}.jpg`;
  const file = dataUrlToFile(frame.dataUrl, name, "image/jpeg");

  // Name the batch after the video before the first frame lands. Left alone,
  // maybeNameBatch() takes the longest common prefix of the filenames, and
  // timestamped names share most of their stamp — three captures collapse to
  // something like "My_Lecture_3_00-0". Only when the batch is otherwise
  // empty, so a video never renames a batch of uploaded slides.
  if (jobs.size === 0 && els.batchName.dataset.userNamed !== "1") {
    els.batchName.value = videoStem;
    els.batchName.dataset.userNamed = "1";
  }

  const before = new Set(jobs.keys());
  await addFiles([file], {
    videoName: videoStem,
    captureSeconds: frame.seconds,
    // Session-only, and deliberately not in the project whitelist: it exists
    // to decide whether an already-captured second can be reused. After a
    // reload the job is still found by jobAtCapture, but with no cropKey the
    // reuse is refused with a message rather than guessed at.
    cropKey: cropKeyOf(videoCropRegion),
    // Snapshotted per capture, not referenced from the (session-only)
    // transcript, so the context survives save/reload with the job.
    transcriptContext: transcriptExcerpt(frame.seconds),
  });
  const added = jobList().find((job) => !before.has(job.id));

  // addFiles reports refusals on the page's error line, which showModal() has
  // made inert — mirror it in here, and do not claim a capture that did not
  // happen. Recording the second regardless would also lock the user out of
  // ever retrying that moment.
  const pageError = els.errorMessage.hidden ? "" : els.errorMessage.textContent;
  if (!added) {
    setVideoError(pageError || "That frame could not be added to the batch.");
    return;
  }

  videoCapturedSeconds.add(frame.seconds);
  videoCaptureCount += 1;

  if (added.state === "invalid") {
    setVideoError(added.error || "That frame could not be decoded.");
    return;
  }
  if (pageError) setVideoError(pageError);
  else
    // The generated filename used to end this line — around fifty characters
    // of it, under every capture. It is on the slide's rail row and in the
    // export already, so the line just confirms the moment, and picks up the
    // running count that used to sit in the capture bar.
    setVideoStatus(
      `Captured ${formatClock(frame.seconds)}${frame.cropped ? " (cropped)" : ""} — ` +
        `added to the batch. ${videoCaptureCount} frame${videoCaptureCount === 1 ? "" : "s"} so far.`
    );

  if (!runMode) return;
  // A job holds its batch slot before its image data is ready; describing it
  // that early would skip it silently. addFiles has already awaited the
  // decode by this point, so base64 is the check that it actually succeeded.
  // describeSingleJob (not describeOne) because it owns the API-key lookup,
  // the cancel flag and the re-render that a bare describeOne would skip.
  // The mode rides through it, so "ocr" marks the slide text-only exactly
  // as the workspace OCR button does.
  if (added.base64 && !batchRunning) describeSingleJob(added.id, runMode);
}

function openVideoDialog() {
  // renderDetail() bails out entirely while an edit is open, so a capture
  // made with one in progress would land in the rail but never appear in the
  // detail pane. Settle the edit on the way in.
  commitPendingEdit();
  setVideoError("");
  setVideoStatus("");
  els.videoDialog.showModal();
}

els.videoBtn.addEventListener("click", openVideoDialog);
els.videoBtnEmpty.addEventListener("click", openVideoDialog);
els.videoClose.addEventListener("click", () => els.videoDialog.close());

// Fires for the close button and for Escape alike, so the object URL and the
// decoder are released down every path out of the dialog.
els.videoDialog.addEventListener("close", () => {
  releaseVideo();
  setCropMode(false);
  els.videoStage.hidden = true;
  els.videoFileName.textContent = "No video chosen yet.";
  els.videoInputLabel.textContent = "Choose a video";
  els.videoInput.value = "";
  els.transcriptBtn.hidden = true;
  els.transcriptHint.hidden = true;
  clearTranscript();
  // close() hands focus back to whichever control opened the dialog — unless
  // that control has gone. Capturing from the empty workspace hides the
  // splash screen and its "Capture slides from a video" button, so a
  // keyboard user's first capture ended with focus on <body>. Land on the
  // slide they just captured instead, or the header's From video button.
  // The test is "focus never made it out of the dialog": when the opener
  // can't take focus, activeElement is still the Close button inside this
  // closed dialog at this point — the browser only drops it to <body> on a
  // later fixup pass, too late to intercept.
  const active = document.activeElement;
  if (!active || active === document.body || els.videoDialog.contains(active)) {
    // The opener only disappears when the batch went from empty to not,
    // i.e. something was captured — so the newest rail row is the slide
    // the user just made, whether or not it is the selected one.
    const newest = els.railList.querySelector("li:last-child .rail-row");
    (newest || els.videoBtn).focus();
  }
});

// A capture that needed a key left its reason on this dialog's error line and
// opened settings on top. Once the key is actually in, the warning has
// outlived the problem — clear it rather than leaving it there to contradict
// the next successful capture.
els.settingsDialog.addEventListener("close", () => {
  if (
    els.videoDialog.open &&
    els.apiKey.value.trim() &&
    els.videoError.textContent === NO_KEY_ERROR
  ) {
    setVideoError("");
  }
});

els.videoInput.addEventListener("change", () => {
  const file = els.videoInput.files && els.videoInput.files[0];
  if (file) loadVideoFile(file);
});

els.transcriptInput.addEventListener("change", async () => {
  const file = els.transcriptInput.files && els.transcriptInput.files[0];
  if (!file) return;
  setVideoError("");

  // Matching names is the pairing rule: it is what says this transcript
  // belongs to this recording, and it catches grabbing last week's captions
  // by mistake. Compared through the same normalisation as the video stem so
  // "My Lecture #3.srt" matches "My Lecture #3.mp4"; a language-tagged name
  // like "My Lecture #3.en.srt" counts as a match too.
  const stem = safeVideoStem(file.name);
  if (!transcriptStemCandidates(file.name).map(stemKey).includes(stemKey(videoStem))) {
    els.transcriptInput.value = "";
    setVideoError(
      `That transcript is named "${file.name}", which doesn't match this video — expected "${videoStem}" with a .srt extension.`
    );
    return;
  }

  let cues = [];
  try {
    cues = parseSrt(await file.text());
  } catch (err) {
    cues = [];
  }
  if (cues.length === 0) {
    els.transcriptInput.value = "";
    setVideoError(`No captions found in "${file.name}" — is it a valid .srt file?`);
    return;
  }

  videoTranscript = {
    stem,
    // Every stem this file answers for, so re-choosing the same video keeps
    // it: a language-tagged "Lecture_3.en.srt" used to be dropped on reload
    // because its literal stem "Lecture_3.en" never equalled "Lecture_3".
    candidates: transcriptStemCandidates(file.name).map(stemKey),
    name: file.name,
    cues,
  };
  const last = cues[cues.length - 1];
  setTranscriptHint(
    `${file.name} — ${cues.length} caption${cues.length === 1 ? "" : "s"} through ${formatClock(last.end)}.`
  );
  setVideoStatus(
    "Transcript attached — captures from here on carry the nearby speech as context."
  );
});

/**
 * A recording whose header carries no length — anything from MediaRecorder,
 * a fragmented MP4 — reports duration as Infinity, sometimes only until the
 * browser works it out and fires durationchange. "Infinity" is not a valid
 * value for the range's max (it silently falls back to 100, leaving all but
 * the first minute and a half unreachable), so the scrubber stands down
 * until there is a real length to scrub against.
 */
function syncVideoDuration() {
  const known = Number.isFinite(els.videoEl.duration) && els.videoEl.duration > 0;
  els.videoScrub.max = String(known ? els.videoEl.duration : 0);
  els.videoScrub.disabled = !known;
  return known;
}

els.videoEl.addEventListener("loadedmetadata", () => {
  const known = syncVideoDuration();
  // Loading a source resets playbackRate to 1, so the chosen speed has to be
  // reapplied or it silently reverts on the next video. Volume and muted are
  // properties of the element and do survive, but are set here too so the
  // controls and the media agree from the first frame.
  els.videoEl.playbackRate = Number(els.videoRate.value) || 1;
  els.videoEl.volume = Number(els.videoVolume.value);
  updateVideoTime();
  updateVolumeUi();
  setVideoStatus(
    known
      ? `Loaded — ${formatClock(els.videoEl.duration)} long. Pause on a slide, then capture.`
      : "Loaded. This file does not report its length, so use play and the skip buttons to move through it."
  );
});
els.videoEl.addEventListener("durationchange", syncVideoDuration);
els.videoEl.addEventListener("error", () => {
  els.videoStage.hidden = true;
  setVideoError("That video could not be played. Try an MP4 (H.264) or WebM file.");
});
els.videoEl.addEventListener("timeupdate", updateVideoTime);
els.videoEl.addEventListener("seeked", updateVideoTime);
els.videoEl.addEventListener("play", updatePlayPauseIcon);
els.videoEl.addEventListener("pause", updatePlayPauseIcon);

els.videoPlayPause.addEventListener("click", () => {
  if (els.videoEl.paused) els.videoEl.play();
  else els.videoEl.pause();
});
els.videoBack.addEventListener("click", () => {
  els.videoEl.currentTime = Math.max(0, els.videoEl.currentTime - VIDEO_SKIP_SECONDS);
});
els.videoFwd.addEventListener("click", () => {
  const end = Number.isFinite(els.videoEl.duration) ? els.videoEl.duration : Infinity;
  els.videoEl.currentTime = Math.min(end, els.videoEl.currentTime + VIDEO_SKIP_SECONDS);
});
els.videoScrub.addEventListener("input", () => {
  els.videoEl.currentTime = Number(els.videoScrub.value);
});

// Enter jumps; Escape abandons the edit and puts the real time back. Both
// stopPropagation so the dialog's own keydown handler does not also act.
els.videoTimeInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    e.stopPropagation();
    seekToTypedTime();
    videoTimeEdited = false;
  } else if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    videoTimeEdited = false;
    els.videoTimeInput.value = formatClock(els.videoEl.currentTime);
    els.videoTimeInput.blur();
  }
});
// Tabbing away with something typed should honour it rather than discard it —
// but only if it WAS typed. Comparing the field against the clock instead
// would seek backwards whenever someone focused the field during playback and
// left without editing, since the readout freezes while it has focus.
let videoTimeEdited = false;
els.videoTimeInput.addEventListener("input", () => {
  videoTimeEdited = true;
});
els.videoTimeInput.addEventListener("blur", () => {
  if (videoTimeEdited) seekToTypedTime();
  videoTimeEdited = false;
  els.videoTimeInput.value = formatClock(els.videoEl.currentTime);
});
// Select the whole thing on focus, so typing replaces the readout instead of
// landing in the middle of it.
els.videoTimeInput.addEventListener("focus", () => els.videoTimeInput.select());

els.videoRate.addEventListener("change", () => {
  els.videoEl.playbackRate = Number(els.videoRate.value) || 1;
});

els.videoMute.addEventListener("click", () => {
  // A silent/audible toggle, not a muted-flag toggle. Those differ once the
  // slider is at zero: the flag is still false, so flipping it would mute an
  // already-silent video, leaving the button labelled "Unmute" both before
  // and after and needing a second press to produce any sound.
  const silent = els.videoEl.muted || els.videoEl.volume === 0;
  if (!silent) {
    els.videoEl.muted = true;
    return;
  }
  if (els.videoEl.volume === 0) {
    els.videoEl.volume = 1;
    els.videoVolume.value = "1";
  }
  els.videoEl.muted = false;
});

els.videoVolume.addEventListener("input", () => {
  els.videoEl.volume = Number(els.videoVolume.value);
  // Dragging up from silence is an unmute in everything but name.
  if (els.videoEl.volume > 0 && els.videoEl.muted) els.videoEl.muted = false;
});

// Covers changes made anywhere — the buttons above, or the media element
// itself — so the icon can never drift out of step with what you hear.
els.videoEl.addEventListener("volumechange", updateVolumeUi);

els.videoCapture.addEventListener("click", () => captureFrame(null));
els.videoCaptureDescribe.addEventListener("click", () => captureFrame("describe"));
els.videoCaptureOcr.addEventListener("click", () => captureFrame("ocr"));

// ----- Crop wiring -----

els.videoCropBtn.addEventListener("click", () => {
  const on = !cropModeOn();
  setCropMode(on);
  setVideoStatus(
    on
      ? "Crop is on — drag across the video to pick the region to capture. Drag again to redraw; press Crop again to clear."
      : "Crop cleared — captures take the full frame again."
  );
});

els.videoCropOverlay.addEventListener("pointerdown", (e) => {
  if (!cropModeOn() || !e.isPrimary) return;
  const point = cropPointFromEvent(e);
  if (!point) return;
  els.videoCropOverlay.setPointerCapture(e.pointerId);
  videoCropDraft = { startX: point.x, startY: point.y, before: videoCropRegion };
  setCropRegion({ x: point.x, y: point.y, w: 0, h: 0 });
  e.preventDefault();
});

els.videoCropOverlay.addEventListener("pointermove", (e) => {
  if (!videoCropDraft) return;
  const point = cropPointFromEvent(e);
  if (point) setCropRegion(cropRegionFromDraft(point));
});

els.videoCropOverlay.addEventListener("pointerup", (e) => {
  if (!videoCropDraft) return;
  const point = cropPointFromEvent(e);
  const region = point ? cropRegionFromDraft(point) : null;
  videoCropDraft = null;
  // A sub-2% drag is a click or a slip, not a selection — a region that
  // tiny would capture a handful of source pixels and describe nothing.
  if (!region || region.w < 0.02 || region.h < 0.02) {
    setCropRegion(null);
    setVideoStatus("Crop selection was too small — drag across the video to pick a larger region.");
    return;
  }
  setCropRegion(region);
  const video = els.videoEl;
  const pw = Math.round(region.w * video.videoWidth);
  const ph = Math.round(region.h * video.videoHeight);
  setVideoStatus(`Cropping captures to a ${pw}×${ph} region. Drag again to redraw; press Crop again to clear.`);
});

els.videoCropOverlay.addEventListener("pointercancel", () => {
  if (!videoCropDraft) return;
  // Back to the region from before the drag started — NOT the current one,
  // which pointermove has been overwriting with the half-drawn draft. A
  // cancelled drag must not leave an unvalidated sliver (possibly 0×0)
  // active, silently cropping every capture after it to a few pixels.
  const before = videoCropDraft.before;
  videoCropDraft = null;
  setCropRegion(before);
});

// Inside the dialog Escape means "back out of crop mode" before it means
// "close the dialog" — cancel fires on Escape for a modal dialog, and
// preventing it keeps the dialog open for that press.
els.videoDialog.addEventListener("cancel", (e) => {
  if (cropModeOn()) {
    e.preventDefault();
    setCropMode(false);
    setVideoStatus("Crop cleared — captures take the full frame again.");
  }
});

// Space would otherwise activate whichever button has focus, and the arrows
// are handled here so they scrub instead of stepping the range widget by its
// tiny 0.01 step. The global review shortcuts already stand down for any open
// dialog, so this only has to cover the dialog's own controls.
els.videoDialog.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (typingInFormField(e.target) && e.target !== els.videoScrub) return;
  if (els.videoStage.hidden) return;

  if (e.key === " " || e.key === "Spacebar") {
    // Space is a button's own activation key. Taking it over everywhere made
    // Close, Crop, Mute and the three Capture buttons toggle playback instead
    // of doing what they say — so the shortcut applies only when focus is
    // not on a control that Space already means something to.
    if (e.target.closest("button, a, select, summary")) return;
    e.preventDefault();
    if (els.videoEl.paused) els.videoEl.play();
    else els.videoEl.pause();
  } else if (e.key === "ArrowLeft") {
    e.preventDefault();
    els.videoEl.currentTime = Math.max(0, els.videoEl.currentTime - VIDEO_SKIP_SECONDS);
  } else if (e.key === "ArrowRight") {
    e.preventDefault();
    const end = Number.isFinite(els.videoEl.duration) ? els.videoEl.duration : Infinity;
    els.videoEl.currentTime = Math.min(end, els.videoEl.currentTime + VIDEO_SKIP_SECONDS);
  }
});

// ---------- Copy buttons ----------

async function copyToClipboard(text, button, label) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    setStatus(`Copied ${label} to clipboard.`);
    // The label only: a button with an icon keeps it.
    const target = button.querySelector("span") || button;
    const original = target.textContent;
    target.textContent = "Copied!";
    setTimeout(() => {
      target.textContent = original;
    }, 1500);
  } catch (err) {
    setError(`Could not copy ${label} to clipboard: ${err.message}`);
  }
}

// ---------- Export: a store-only .zip, built by hand ----------
//
// The page's CSP forbids third-party scripts, so there's no JSZip to reach
// for — and there's no need for one. These are small HTML text files (plus
// the source slide images); storing them uncompressed keeps the writer to a
// CRC table and three record layouts.

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBlob(files) {
  const encoder = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;

  const now = new Date();
  const dosTime =
    ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xffff;
  const dosDate =
    (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;

  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const data = file.bytes || encoder.encode(file.content);
    const crc = crc32(data);

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); // local file header
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0x0800, true); // UTF-8 filenames
    lv.setUint16(8, 0, true); // stored, no compression
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);

    chunks.push(local, data);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true); // central directory header
    cv.setUint16(4, 20, true); // version made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    central.push(cd);

    offset += local.length + data.length;
  }

  const centralSize = central.reduce((total, c) => total + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); // end of central directory
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  return new Blob([...chunks, ...central, eocd], { type: "application/zip" });
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** A file name made safe; `name` is taken as a file's name, its extension
    dropped, unless keepDots (a batch name: "Week 3.1" is not "Week 3"). */
function safeFileStem(name, taken, { keepDots = false } = {}) {
  let stem = (keepDots ? name : name.replace(/\.[^.]+$/, ""))
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    // Nor dots at either end: ".." from a hand-made project file would make
    // an export folder write above the zip's own folder.
    .replace(/^[.-]+|[.-]+$/g, "");
  if (!stem) stem = "slide";
  let candidate = stem;
  let n = 2;
  while (taken.has(candidate)) {
    candidate = `${stem}-${n}`;
    n += 1;
  }
  taken.add(candidate);
  return candidate;
}

// Every approved slide in the batch becomes one <img> + description block in
// a single HTML fragment, in rail order — meant to be pasted whole into one
// Studio HTML component below the video(s) it describes. The <img> points at
// /static/<filename>, matching how Studio serves a file uploaded through
// Files & Uploads; alt is left empty because the description text
// immediately follows it on the page, so a screen reader isn't given the
// same content twice. A slide captured from a video gets a <figure> wrapper
// carrying its timestamp instead — see exportBlockFor.
/**
 * The name a slide's image gets in the zip and in its /static/ src — the two
 * must agree, and both end up in a URL. Spaces were already rewritten because
 * they break /static/ links once pasted into Studio; "#", "?" and "%" break
 * them worse ("#" turns the rest of the path into a fragment, "%" starts an
 * escape the server rejects), and a name from an imported project file could
 * carry a directory or "..", which a zip extractor would honour. So: basename
 * only, a conservative character set, and a lowercase alphanumeric extension.
 */
function exportFileName(name) {
  const base = String(name || "").split(/[\\/]/).pop().trim();
  const dot = base.lastIndexOf(".");
  const rawStem = dot > 0 ? base.slice(0, dot) : base;
  const rawExt = dot > 0 ? base.slice(dot + 1) : "";
  const stem =
    rawStem.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "") || "slide";
  const ext = rawExt.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  return ext ? `${stem}.${ext}` : stem;
}

function uniqueName(name, taken) {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  let candidate = name;
  let n = 2;
  while (taken.has(candidate)) {
    candidate = `${stem}-${n}${ext}`;
    n += 1;
  }
  taken.add(candidate);
  return candidate;
}

/** The on-disk extension for a media type the app accepts, or null. */
function extensionFor(mediaType) {
  return { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" }[mediaType] || null;
}

function renameExtension(name, ext) {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  return `${stem}.${ext}`;
}

/** ISO 8601 duration ("PT4M32S") — the only form <time datetime> accepts for
 *  an offset into a recording. */
function isoDuration(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds || 0));
  return `PT${Math.floor(s / 3600)}H${Math.floor((s % 3600) / 60)}M${s % 60}S`;
}

/**
 * One slide's block in the exported fragment, shaped as:
 *
 *   <h2 tabindex="0">title</h2>       (tabindex so the slide sections are
 *   <p>opening summary</p>            keyboard-reachable in Studio)
 *   <figure> img + timestamp </figure>  — or a bare <img> for uploads
 *   ...rest of the description...
 *
 * The image sits after the title and opening sentence rather than in front
 * of everything, so a listener hears what the slide is before meeting it.
 * The <figure>/<figcaption> pair is reserved for the slide image and its
 * timestamp: any figure the model wrote inside a description is unwrapped
 * (its caption becoming a <p>) — the prompt now forbids them, but slides
 * described before that change still carry some.
 *
 * The caption is derived from job.captureSeconds rather than parsed back out
 * of the filename: the name is user-editable and gets rewritten on the way
 * out (spaces, extension, de-duplication suffix), so it is not a reliable
 * carrier. The DOM work here operates on already-sanitized resultHtml and
 * our own image markup — nothing untrusted. Running the result through the
 * app's own sanitizer instead would strip the /static/ src and then drop
 * the <img> entirely.
 */
/**
 * Retags every heading in a fragment so the shallowest one lands on
 * `titleLevel`, keeping the gaps between levels intact — a description of
 * h2 title + h3 subsections becomes h3 + h4 at titleLevel 3. The shift is
 * relative because retagging only the top would flatten the outline.
 *
 * There is no h7, so a deep description at a deep starting level clamps at
 * h6; the clamped levels lose their distinction from one another, which is
 * why the caller counts clamps and reports them.
 */
function shiftHeadings(container, titleLevel) {
  const headings = [...container.querySelectorAll("h1, h2, h3, h4, h5, h6")];
  if (headings.length === 0) return { titleEls: [], clamped: 0 };
  const levelOf = (el) => Number(el.tagName[1]);
  const shallowest = Math.min(...headings.map(levelOf));
  const delta = titleLevel - shallowest;
  let clamped = 0;
  const titleEls = [];
  for (const el of headings) {
    const wanted = levelOf(el) + delta;
    const level = Math.min(6, Math.max(1, wanted));
    if (level !== wanted) clamped += 1;
    const replacement = document.createElement(`h${level}`);
    for (const attr of el.attributes) replacement.setAttribute(attr.name, attr.value);
    while (el.firstChild) replacement.appendChild(el.firstChild);
    el.replaceWith(replacement);
    if (levelOf(el) === shallowest) titleEls.push(replacement);
  }
  return { titleEls, clamped };
}

// The learner document reuses this with three differences, each an option
// here so the Studio export stays exactly as it was: the image is built in
// (imageSrc, a data: URL) rather than a /static/ path; titles get no
// tabindex, which exists for Studio and is only a stray tab stop in a page of
// its own; and the gap above each visual comes from that page's stylesheet
// (inlineGap: false), since there is no editor there to strip it.
function exportBlockFor({ job, imageName, titleLevel, position, total, imageSrc, imageSize, focusableTitles = true, inlineGap = true, altText = false }) {
  const container = document.createElement("div");
  container.innerHTML = job.resultHtml;
  // "Same as the previous visual." has no heading, so it had no place in a
  // page's headings and no "Visual N of M": heading navigation skipped it and
  // the count jumped. It takes the title of the visual it repeats.
  if (isSameAsPrevious(job) && !container.querySelector("h1, h2, h3, h4, h5, h6")) {
    const prev = previousInSegment(job);
    const source = document.createElement("div");
    source.innerHTML = (prev && contextHtml(prev)) || "";
    const title = source.querySelector("h1, h2, h3, h4, h5, h6");
    const heading = document.createElement("h2");
    heading.textContent = title ? title.textContent.trim() : "The same visual again";
    container.prepend(heading);
  }

  // Relative shift, then the slide title gets its tabindex — keyed to
  // whatever level the title ended up on, not a hardcoded h2.
  const { titleEls, clamped } = shiftHeadings(container, titleLevel);
  if (focusableTitles) titleEls.forEach((h) => h.setAttribute("tabindex", "0"));

  // "Slide 3 of 12" ahead of the title, so heading navigation says where you
  // are in the sequence. A span, not part of the title text, so the title
  // still reads as itself.
  if (position && titleEls.length > 0) {
    const counter = document.createElement("span");
    counter.className = "visual-count";
    counter.textContent = `Visual ${position} of ${total}: `;
    titleEls[0].prepend(counter);
  }

  container.querySelectorAll("figcaption").forEach((caption) => {
    const p = document.createElement("p");
    while (caption.firstChild) p.appendChild(caption.firstChild);
    caption.replaceWith(p);
  });
  container.querySelectorAll("figure").forEach((figure) => {
    while (figure.firstChild) figure.parentNode.insertBefore(figure.firstChild, figure);
    figure.remove();
  });

  const holder = document.createElement("div");
  // Width and height let a page reserve the image's space before it decodes;
  // only the learner document knows them, since the Studio export resizes
  // nothing it does not have to.
  const size = imageSize ? ` width="${imageSize.width}" height="${imageSize.height}"` : "";
  const img = `<img src="${escapeHtml(imageSrc || `/static/${imageName}`)}" alt=""${size}>`;
  // Number.isFinite, not truthiness: a frame captured at 0:00 is legitimate
  // and its timestamp is 0.
  // The caption leads the figure. <figure> takes a <figcaption> as either its
  // first or its last child, and first is the one that reads in order here:
  // the title says what the visual is, the caption says where in the
  // recording it comes from, and only then does the image itself arrive.
  holder.innerHTML = Number.isFinite(job.captureSeconds)
    ? `<figure>\n` +
      `<figcaption>Visual in video at <time datetime="${isoDuration(job.captureSeconds)}">${formatClock(job.captureSeconds)}</time></figcaption>\n` +
      `${img}\n</figure>`
    : img;

  // Placement anchor: the leading heading, and nothing else. The figure goes
  // between the title and the description's own opening sentence, so a block
  // reads title → timestamp → image → summary → the rest, with the prose
  // running unbroken from the summary onward.
  const first = container.children[0];
  const anchor = first && /^H[1-6]$/.test(first.tagName) ? first : null;

  // The learner PDF with the descriptions as alt text: the title stays on the
  // page, and the rest of the description goes with the image, for
  // learner-pdf.mjs to read into its alt text. It is never shown.
  if (altText) {
    const key = `alt-${job.id}`;
    const described = document.createElement("div");
    described.setAttribute("data-alt-for", key);
    described.hidden = true;
    for (const node of [...container.childNodes]) if (node !== anchor) described.append(node);
    holder.querySelector("img").setAttribute("data-alt-from", key);
    container.append(...holder.childNodes, described);
    return { html: container.innerHTML, clamped };
  }

  const imageNodes = [document.createTextNode("\n"), ...holder.childNodes, document.createTextNode("\n")];
  if (anchor) imageNodes.reverse().forEach((node) => anchor.after(node));
  else imageNodes.reverse().forEach((node) => container.prepend(node));

  // Every visual opens with the same gap above it. Blocks are joined with
  // nothing between them, so until now the gap came from whatever ended the
  // block before: a description's last paragraph carried a margin, but a
  // slide that is only a heading — a title card run through Text & math —
  // ends on its image, and the next visual's "Visual 11 of 20" title sat
  // directly under it, reading as that image's caption.
  //
  // On the block's first element, not a wrapper: Studio's visual editor has
  // been seen to drop a style from a <section>, and the first element is
  // almost always the title heading. rem rather than em, so a heading's
  // larger font does not make its gap bigger than a bare image's would be.
  const lead = container.firstElementChild;
  if (lead && inlineGap) lead.style.marginTop = "2rem";

  return { html: container.innerHTML, clamped };
}

// Downscales to EXPORT_RESIZE_WIDTH only when the image is wider than that
// (never upscales); returns the original bytes untouched otherwise. Runs
// against the true original bytes, not whatever was resized for the API.
// PNGs stay PNG — lossless, no compression artifacts on the text and line
// art typical of slides; other formats re-encode as high-quality JPEG.
async function resizeImageForExport(base64, mediaType) {
  const img = await loadImageElement(`data:${mediaType};base64,${base64}`);
  if (img.naturalWidth <= EXPORT_RESIZE_WIDTH) {
    return { base64, bytes: base64ToBytes(base64), ext: null, width: img.naturalWidth, height: img.naturalHeight };
  }

  const scale = EXPORT_RESIZE_WIDTH / img.naturalWidth;
  const targetW = EXPORT_RESIZE_WIDTH;
  const targetH = Math.max(1, Math.round(img.naturalHeight * scale));

  const canvas = document.createElement("canvas");
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext("2d");
  const keepPng = mediaType === "image/png";
  if (!keepPng) {
    // JPEG has no alpha channel; flatten onto white first.
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, targetW, targetH);
  }
  ctx.drawImage(img, 0, 0, targetW, targetH);

  const resizedDataUrl = keepPng
    ? canvas.toDataURL("image/png")
    : canvas.toDataURL("image/jpeg", EXPORT_JPEG_QUALITY);
  const resizedBase64 = resizedDataUrl.slice(resizedDataUrl.indexOf(",") + 1);
  return { base64: resizedBase64, bytes: base64ToBytes(resizedBase64), ext: keepPng ? null : "jpg", width: targetW, height: targetH };
}

async function exportApproved() {
  if (saveInProgress) {
    setStatus("Another file is still being saved. Export once it is done.");
    return;
  }
  saveInProgress = true;
  try {
    const batch = els.batchName.value.trim() || "Untitled batch";
    const target = await askWhereToSave(`${safeFileStem(batch, new Set(), { keepDots: true })}-descriptions.zip`, "zip");
    if (target === "cancelled") {
      setStatus("Not exported: the save was cancelled.");
      return;
    }
    // Nothing in here used to catch: a slide whose bytes would not decode
    // rejected the click handler's promise, and the button just did nothing.
    try {
      if (!(await exportApprovedNow(target))) await discardSaveTarget(target);
    } catch (err) {
      await discardSaveTarget(target);
      setError(`Export failed: ${(err && err.message) || err}`);
    }
  } finally {
    saveInProgress = false;
  }
}

/**
 * The approved slides' images, ready to go out: the original bytes where the
 * project has them, resized when Settings says so, each with a unique,
 * URL-safe name. Shared by the Studio zip and the learner downloads, so the
 * same visual is the same picture in all three.
 *
 * Each entry is { job, name, base64, bytes, mediaType, width, height,
 * imageName }. mediaType follows
 * the bytes, not the original file — a resize can turn a JPEG-named source
 * into JPEG bytes, and an API copy is JPEG whatever its name says.
 */
async function prepareApprovedImages(only) {
  // What's exported must be what's on screen — including an edit that
  // hasn't been explicitly saved yet.
  commitPendingEdit();
  // `only`: the slides asked for by name (one slide's own page), approved or
  // not; otherwise every approved one.
  const approved = only || jobList().filter((j) => j.state === "done" && j.approved);
  const shouldResize = els.exportResize.checked;

  const prepared = [];
  const skipped = [];
  let apiCopies = 0;
  for (const job of approved) {
    const hasOriginal = !!job.originalBase64;
    const base64 = hasOriginal ? job.originalBase64 : job.base64;
    const mediaType = hasOriginal ? job.originalMediaType : job.mediaType;
    let name = exportFileName(job.name);
    // Small enough to be sent as it was uploaded (neither resized nor
    // re-encoded), a slide keeps no separate original: the copy it has is
    // the original. Its type has to agree with its name, as a re-encoded
    // copy's would not, in a file that never recorded how it was prepared.
    const ext0 = extensionFor(mediaType);
    const lower = name.toLowerCase();
    const nameAgrees = !ext0 || lower.endsWith(`.${ext0}`) || (ext0 === "jpg" && lower.endsWith(".jpeg"));
    const asUploaded = !hasOriginal && !job.resized && !job.recompressed && nameAgrees;
    if (!hasOriginal && !asUploaded) {
      // The API copy is what there is — a project file from before originals
      // were carried through import, or one edited by hand. It was re-encoded
      // for upload, so the bytes are JPEG whatever the name says; the name
      // has to follow the bytes or Studio serves a .png that isn't one.
      apiCopies += 1;
      const ext = extensionFor(mediaType);
      if (ext && !name.toLowerCase().endsWith(`.${ext}`)) name = renameExtension(name, ext);
    }
    let bytes = null;
    try {
      bytes = base64 ? base64ToBytes(base64) : null;
    } catch (_err) {
      bytes = null;
    }
    if (!bytes || bytes.length === 0) {
      skipped.push(job.name);
      continue;
    }
    // The size of the bytes going out: an original's when the project has
    // one, the API copy's otherwise. Never the API copy's for an original —
    // a project without the original's size leaves it unknown, and the
    // learner download measures the image instead of drawing it squashed.
    const width = hasOriginal ? job.originalWidth : job.width;
    const height = hasOriginal ? job.originalHeight : job.height;
    // The base64 travels with the bytes, so the learner download does not
    // encode again what it already has.
    if (!shouldResize) {
      prepared.push({ job, name, base64, bytes, mediaType, width, height });
      continue;
    }
    try {
      const resized = await resizeImageForExport(base64, mediaType);
      prepared.push({
        job,
        name: resized.ext ? renameExtension(name, resized.ext) : name,
        base64: resized.base64,
        bytes: resized.bytes,
        mediaType: resized.ext === "jpg" ? "image/jpeg" : mediaType,
        width: resized.width,
        height: resized.height,
      });
    } catch (_err) {
      // A slide that resized fine for upload should always resize fine here
      // too — but if decoding somehow fails, exporting the original is
      // better than dropping the image from the zip entirely.
      prepared.push({ job, name, base64, bytes, mediaType, width, height });
    }
  }

  const imageNames = new Set();
  const entries = prepared.map((p) => ({ ...p, imageName: uniqueName(p.name, imageNames) }));
  return { approved, entries, skipped, apiCopies, shouldResize };
}

/** "Nothing was exported — a.png has no image data." */
function nothingExportedMessage(skipped) {
  return `Nothing was exported — ${skipped.join(", ")} ${skipped.length === 1 ? "has" : "have"} no image data.`;
}

/**
 * Where to save a file, asked at the click: the browser's own Save dialog,
 * where it has one (Chrome, Edge), so the person picks the folder and the
 * name. Elsewhere (Safari, Firefox) null, and the file goes to Downloads as
 * an ordinary download. Asked before the file is made: the browser only
 * opens the dialog straight after a click, and making a zip or a PDF can
 * take longer than that. Resolves to "cancelled" if they cancel.
 */
const SAVE_TYPES = {
  zip: { description: "Zip archive", accept: { "application/zip": [".zip"] } },
  html: { description: "Web page", accept: { "text/html": [".html"] } },
  pdf: { description: "PDF document", accept: { "application/pdf": [".pdf"] } },
  json: { description: "DescribeMe project", accept: { "application/json": [".json"] } },
};
// One save at a time: a second click while a Save dialog is open was
// refused one, and fell back to an ordinary download beside it.
let saveInProgress = false;

async function askWhereToSave(fileName, kind) {
  if (typeof window.showSaveFilePicker !== "function") return null;
  try {
    return await window.showSaveFilePicker({ suggestedName: fileName, id: "describeme-save", types: [SAVE_TYPES[kind]] });
  } catch (err) {
    if (err && err.name === "AbortError") return "cancelled";
    // Refused (the click no longer counts, a sandboxed frame): download.
    return null;
  }
}

/** The file the Save dialog made, taken away again when nothing was written
    to it: the browser creates it as soon as a place is picked. */
async function discardSaveTarget(target) {
  if (!target || target === "cancelled" || typeof target.remove !== "function") return;
  try {
    // Only an empty file: one picked to be replaced still holds what it held
    // before, and nothing was written over it, so it stays.
    const file = typeof target.getFile === "function" ? await target.getFile() : null;
    if (!file || file.size > 0) return;
    await target.remove();
  } catch (_err) {
    // Gone already, or not ours to remove: an empty file at worst.
  }
}

/** Writes the file where askWhereToSave said, or downloads it. The name it
    went out under, for the status line. */
async function saveBlob(blob, fileName, target) {
  if (target && target !== "cancelled") {
    const writable = await target.createWritable();
    await writable.write(blob);
    await writable.close();
    return target.name || fileName;
  }
  downloadBlob(blob, fileName);
  return fileName;
}

function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/**
 * The exported slides whose description leans on the slide before them (it
 * says "Same as the previous visual", or describes what changed) when that
 * slide is not in the export: a learner would be told of a visual they never
 * get. Names them, for a note, rather than stopping the export.
 */
function dependentsWithoutPrevious(entries) {
  const exported = new Set(entries.map((e) => e.job));
  return entries
    .map((e) => e.job)
    .filter((job) => buildsOnPrevious(job) && !exported.has(previousInSegment(job)))
    .map((job) => job.name);
}

/**
 * Whether a description needs the visual before it to make sense: it is
 * "Same as the previous visual", or it describes a change to the same graph,
 * which the rules have it say under the previous description's own title. A
 * description of a new visual, written with the slide before in view but
 * complete without it, is not. With the slide before gone, it may be.
 */
function buildsOnPrevious(job) {
  if (isSameAsPrevious(job)) return true;
  if (!job.contextFrom || job.contextFrom.html == null) return false;
  const prev = previousInSegment(job);
  if (!prev) return true;
  const title = firstHeadingText(job.resultHtml);
  return !!title && title === firstHeadingText(contextHtml(prev));
}

function firstHeadingText(html) {
  const m = /<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i.exec(html || "");
  return m ? m[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim().toLowerCase() : "";
}

function dependentsNote(names) {
  if (names.length === 0) return "";
  return (
    `${names.join(", ")} ${names.length === 1 ? "builds" : "build"} on the visual before ${names.length === 1 ? "it" : "them"}, ` +
    `which is not in the export, so the description may refer to a visual that is not there. ` +
    `Approve the visual before, or describe ${names.length === 1 ? "it" : "them"} again on ${names.length === 1 ? "its" : "their"} own.`
  );
}

/**
 * The Studio fragment for some approved visuals: their blocks under an
 * optional heading, numbered among themselves. `title` is the batch's name,
 * or a segment's in Export all.
 */
function exportFragment(entries, title) {
  // The fragment lands inside a page that already has headings, so its
  // titles sit at the configured level and everything below shifts with
  // them. The batch heading, when asked for, sits one level above the
  // titles — clamped at h1, so titles at h2 still get a parent.
  const titleLevel = Number(els.exportHeadingLevel.value) || 3;
  const counted = els.exportSlideCounts.checked;
  const total = entries.length;
  const blocks = entries.map((entry, i) =>
    exportBlockFor({ ...entry, titleLevel, position: counted ? i + 1 : 0, total })
  );

  let html = "";
  if (els.exportBatchHeading.checked) {
    const batchLevel = Math.max(1, titleLevel - 1);
    // The total up front is the half of this that matters most: it says how
    // long the sequence is before anyone starts scrolling it.
    const heading = counted
      ? `${escapeHtml(title)} — ${total} visual${total === 1 ? "" : "s"}`
      : escapeHtml(title);
    html += `<h${batchLevel}>${heading}</h${batchLevel}>\n\n`;
  } else if (counted) {
    // No heading to carry it, so the count leads as a plain sentence — still
    // ahead of the first slide, which is the point.
    html += `<p>${total} visual${total === 1 ? "" : "s"}, described in order.</p>\n\n`;
  }
  html += blocks.map((b) => b.html).join("\n\n") + "\n";
  return { html, clamped: blocks.filter((b) => b.clamped > 0).length };
}

async function exportApprovedNow(target) {
  const { approved, entries, skipped, apiCopies, shouldResize } = await prepareApprovedImages();
  if (approved.length === 0) return;
  const batch = els.batchName.value.trim() || "Untitled batch";
  const prepared = entries;
  if (entries.length === 0) {
    setError(nothingExportedMessage(skipped));
    return;
  }
  const titleLevel = Number(els.exportHeadingLevel.value) || 3;

  // One segment is today's export. More is Export all: a folder per
  // segment, each with its own description.html and static/, numbered within
  // itself. The image names are unique across the whole export, since every
  // segment's images go into the one Files & Uploads of the course.
  const segments = new Map();
  for (const entry of entries) {
    const key = segmentKey(entry.job);
    if (!segments.has(key)) segments.set(key, []);
    segments.get(key).push(entry);
  }
  const files = [];
  let clampedSlides = 0;
  if (segments.size === 1) {
    const { html, clamped } = exportFragment(entries, batch);
    clampedSlides = clamped;
    files.push({ name: "description.html", content: html });
    for (const { imageName, bytes } of entries) files.push({ name: `static/${imageName}`, bytes });
  } else {
    const folders = new Set();
    for (const members of segments.values()) {
      const label = segmentLabel(members[0].job);
      // A stand-in extension for safeFileStem to take off, so a dot in the
      // name (UCE.3_L2) is kept.
      const folder = safeFileStem(`${label}.folder`, folders);
      const { html, clamped } = exportFragment(members, label);
      clampedSlides += clamped;
      files.push({ name: `${folder}/description.html`, content: html });
      for (const { imageName, bytes } of members) files.push({ name: `${folder}/static/${imageName}`, bytes });
    }
  }

  const savedAs = await saveBlob(buildZipBlob(files), `${safeFileStem(batch, new Set(), { keepDots: true })}-descriptions.zip`, target);
  const notes = [];
  if (segments.size > 1) notes.push(`One folder for each of the ${segments.size} segments.`);
  const dependents = dependentsNote(dependentsWithoutPrevious(entries));
  if (dependents) notes.push(dependents);
  if (apiCopies > 0) {
    // Not "full resolution" — say what actually went out.
    notes.push(
      `${apiCopies} image${apiCopies === 1 ? " has" : "s have"} no original in this project, so the copy ` +
        `that was sent to the API (up to ${MAX_IMAGE_EDGE}px, JPEG) was exported instead.`
    );
  }
  if (skipped.length > 0) {
    notes.push(`Skipped ${skipped.join(", ")} — no image data.`);
  }
  if (clampedSlides > 0) {
    // Not silent: the outline in those slides is flatter than the model
    // wrote it, and the fix is a shallower starting level.
    notes.push(
      `${clampedSlides} slide${clampedSlides === 1 ? " has" : "s have"} subheadings too deep to fit below ` +
        `h${titleLevel} — they were capped at h6. Start titles at a shallower level to keep every level distinct.`
    );
  }
  setStatus(
    `Exported ${prepared.length} approved description${prepared.length === 1 ? "" : "s"} — ` +
      (shouldResize ? "images resized to 800px wide." : apiCopies > 0 ? "images as available." : "images at full resolution.") +
      (notes.length ? ` ${notes.join(" ")}` : "") +
      (target ? ` Saved as ${savedAs}.` : "")
  );
  return true;
}

els.exportBtn.addEventListener("click", exportApproved);

// ---------- Learner downloads ----------
//
// The zip is for a course team: a fragment to paste into Studio and images to
// upload beside it. These are for learners: one file to keep, with every
// approved visual and its description in order and the images built in.
//
// HTML is the one to recommend. Its equations stay MathML, which a screen
// reader lets a learner explore term by term, and its text reflows for zoom
// and small screens. The PDF is for whoever needs a PDF: tagged, claiming
// PDF/UA-1, built from this same HTML by learner-pdf.mjs, where its one
// difference — how equations are read — is explained.

const LEARNER_STYLE = `
:root { color-scheme: light dark; --ink: #1d1b19; --muted: #5b554d; --rule: #d8d2c8; --head: #f3efe8; --link: #1f5fa8; }
@media (prefers-color-scheme: dark) { :root { --ink: #ece8e1; --muted: #b3aca1; --rule: #4a453e; --head: #2a2723; --link: #8cb8ff; } }
* { box-sizing: border-box; }
body { margin: 0; color: var(--ink); background: Canvas; font: 1.125rem/1.65 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 46rem; margin: 0 auto; padding: 2rem 1.25rem 4rem; }
h1 { font-size: 2rem; line-height: 1.2; margin: 0 0 .5rem; }
h2 { font-size: 1.45rem; line-height: 1.3; margin: 3rem 0 .75rem; padding-top: 1.5rem; border-top: 1px solid var(--rule); }
h3, h4, h5, h6 { font-size: 1.15rem; margin: 1.6rem 0 .5rem; }
.visual-count { color: var(--muted); font-weight: 600; }
p, li { margin: 0 0 .9rem; }
figure { margin: 1rem 0 1.25rem; }
figcaption { color: var(--muted); font-size: 1rem; margin-bottom: .5rem; }
img { display: block; max-width: 100%; height: auto; margin: 1rem 0 1.25rem; border: 1px solid var(--rule); }
math { font-size: 1.1em; font-family: math; }
math[display="block"] { margin: 1rem 0; overflow-x: auto; }
table { border-collapse: collapse; margin: 1rem 0 1.25rem; display: block; overflow-x: auto; }
th, td { border: 1px solid var(--rule); padding: .4rem .7rem; text-align: left; vertical-align: top; }
th { background: var(--head); }
a { color: var(--link); }
@media print {
  body { font-size: 11pt; }
  main { max-width: none; padding: 0; }
  h2 { break-after: avoid; }
  img, figure, table, math[display="block"] { break-inside: avoid; }
}
`;

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/**
 * The learner HTML document, complete. Titles are always <h2> under the
 * batch name as <h1> — this is a page of its own, not a fragment inside a
 * Studio page, so "Slide titles start at" and the batch-heading option do
 * not apply. Numbering and resizing follow Settings as they do for the zip.
 *
 * The file carries its own CSP: it only ever needs its inline styles and its
 * data: images, so it is told it may load nothing else, wherever it is
 * opened from.
 */
/** The learner download's file name, without its extension. */
function learnerStem(batch) {
  return `${safeFileStem(batch, new Set(), { keepDots: true })}-visual-descriptions`;
}

async function learnerDocument({ altText = false } = {}) {
  const prep = await prepareApprovedImages();
  if (prep.approved.length === 0) return null;
  if (prep.entries.length === 0) throw new Error(nothingExportedMessage(prep.skipped));

  const batch = els.batchName.value.trim() || "Untitled batch";
  const counted = els.exportSlideCounts.checked;
  const total = prep.entries.length;
  // Several segments: each under an <h2> of its name, its visuals as <h3>
  // and numbered within it, as Export all numbers them.
  const segmentOf = new Map();
  for (const entry of prep.entries) {
    const key = segmentKey(entry.job);
    if (!segmentOf.has(key)) segmentOf.set(key, []);
    segmentOf.get(key).push(entry);
  }
  const multi = segmentOf.size > 1;
  const blocks = [];
  for (const members of segmentOf.values()) {
    if (multi) {
      const label = escapeHtml(segmentLabel(members[0].job));
      // "Cronin_S4 — 3 visuals", as Export all heads a segment.
      const count = counted ? ` — ${members.length} visual${members.length === 1 ? "" : "s"}` : "";
      blocks.push({ html: `<h2>${label}${count}</h2>`, clamped: 0 });
    }
    for (const [i, entry] of members.entries()) {
      const src = `data:${entry.mediaType};base64,${entry.base64 || bytesToBase64(entry.bytes)}`;
      // Known from preparing the image; decoded only for a project old enough
      // not to have recorded it.
      let imageSize = Number.isFinite(entry.width) && Number.isFinite(entry.height) ? { width: entry.width, height: entry.height } : null;
      if (!imageSize) {
        try {
          const img = await loadImageElement(src);
          imageSize = { width: img.naturalWidth, height: img.naturalHeight };
        } catch (_err) {
          imageSize = null; // still shown; it just cannot reserve its space
        }
      }
      blocks.push(
        exportBlockFor({
          ...entry,
          titleLevel: multi ? 3 : 2,
          position: counted ? i + 1 : 0,
          total: members.length,
          imageSrc: src,
          imageSize,
          focusableTitles: false,
          inlineGap: false,
          altText,
        })
      );
    }
  }
  const title = `${batch}: visual descriptions`;
  // With the descriptions as alt text, the page says where they are: nobody
  // looking at it can see them.
  const lead = altText
    ? `<p>${counted ? `${total} visual${total === 1 ? "" : "s"}. ` : ""}Each visual's description is its image's alt text, which a screen reader reads.</p>\n`
    : counted
      ? `<p>${total} visual${total === 1 ? "" : "s"}, described in order.</p>\n`
      : "";
  const html =
    `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">\n` +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">\n` +
    `<title>${escapeHtml(title)}</title>\n<style>${LEARNER_STYLE}</style>\n</head>\n<body>\n<main>\n` +
    `<h1>${escapeHtml(batch)}</h1>\n${lead}\n` +
    blocks.map((b) => b.html).join("\n\n") +
    `\n</main>\n</body>\n</html>\n`;
  return {
    html,
    stem: learnerStem(batch),
    total,
    skipped: prep.skipped,
    clamped: blocks.filter((b) => b.clamped > 0).length,
    dependents: dependentsWithoutPrevious(prep.entries),
  };
}

// ---------- One slide as a page of its own ----------
//
// A long description that an image elsewhere links to: one complete page,
// the visual's title as its <h1>, the image built in, the description under
// it. The learner HTML document for one visual, without the batch around it.

async function slidePageDocument(job) {
  const prep = await prepareApprovedImages([job]);
  if (prep.entries.length === 0) throw new Error(nothingExportedMessage(prep.skipped));
  const entry = prep.entries[0];
  const block = exportBlockFor({
    ...entry,
    titleLevel: 1,
    position: 0,
    total: 1,
    imageSrc: `data:${entry.mediaType};base64,${entry.base64 || bytesToBase64(entry.bytes)}`,
    imageSize: Number.isFinite(entry.width) && Number.isFinite(entry.height) ? { width: entry.width, height: entry.height } : null,
    focusableTitles: false,
    inlineGap: false,
  });
  const holder = document.createElement("div");
  holder.innerHTML = block.html;
  // A page has one <h1>. A description with no heading takes the file's
  // name for it, so the page still has a title to be found by.
  let h1 = holder.querySelector("h1");
  if (!h1) {
    h1 = document.createElement("h1");
    h1.textContent = job.name.replace(/\.[^.]+$/, "");
    holder.prepend(h1, "\n");
  }
  const title = h1.textContent.trim() || job.name;
  const html =
    `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">\n` +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">\n` +
    `<title>${escapeHtml(title)}</title>\n<style>${LEARNER_STYLE}</style>\n</head>\n<body>\n<main>\n` +
    holder.innerHTML +
    `\n</main>\n</body>\n</html>\n`;
  return { html, stem: `${safeFileStem(job.name, new Set())}-description` };
}

async function downloadSlidePage(jobId) {
  const job = jobs.get(jobId);
  if (!job || job.state !== "done" || isBlankDescription(job)) return;
  if (saveInProgress) {
    setStatus("Another file is still being saved. Try again once it is done.");
    return;
  }
  saveInProgress = true;
  let target = null;
  try {
    target = await askWhereToSave(`${safeFileStem(job.name, new Set())}-description.html`, "html");
    if (target === "cancelled") {
      setStatus("Not saved: the save was cancelled.");
      return;
    }
    const doc = await slidePageDocument(job);
    const savedAs = await saveBlob(new Blob([doc.html], { type: "text/html;charset=utf-8" }), `${doc.stem}.html`, target);
    const notes = [];
    if (!job.approved) notes.push("It is not approved yet.");
    // Alone on a page, there is no visual before it to be the same as.
    if (buildsOnPrevious(job)) notes.push("Its description builds on the visual before it, which is not on this page.");
    setStatus(`${target ? "Saved" : "Downloaded"} ${savedAs}, a page for ${job.name}.${notes.length ? ` ${notes.join(" ")}` : ""}`);
  } catch (err) {
    if (target && target !== "cancelled") await discardSaveTarget(target);
    setError(`The page could not be made: ${(err && err.message) || err}`);
  } finally {
    saveInProgress = false;
  }
}

function setLearnerStatus(message) {
  els.learnerStatus.textContent = message;
}

function setLearnerError(message) {
  els.learnerError.textContent = message;
  els.learnerError.hidden = !message;
}

function learnerNotes(doc) {
  const notes = [];
  if (doc.skipped.length > 0) notes.push(`Skipped ${doc.skipped.join(", ")} — no image data.`);
  if (doc.dependents && doc.dependents.length > 0) notes.push(dependentsNote(doc.dependents));
  if (doc.clamped > 0) {
    notes.push(`${doc.clamped} visual${doc.clamped === 1 ? " has" : "s have"} subheadings deeper than h6, so the deepest share a level.`);
  }
  return notes.length ? ` ${notes.join(" ")}` : "";
}

let learnerBusy = false;

function setLearnerBusy(busy) {
  learnerBusy = busy;
  els.learnerHtmlBtn.disabled = busy;
  els.learnerPdfBtn.disabled = busy;
  els.learnerPdfAltBtn.disabled = busy;
  els.learnerDialog.querySelector(".sheet-body").setAttribute("aria-busy", busy ? "true" : "false");
}

async function runLearnerDownload(kind, options = {}) {
  if (learnerBusy) return;
  if (saveInProgress) {
    setLearnerError("Another file is still being saved. Try again once it is done.");
    return;
  }
  saveInProgress = true;
  try {
    await runLearnerDownloadNow(kind, options);
  } finally {
    saveInProgress = false;
  }
}

async function runLearnerDownloadNow(kind, { altText = false } = {}) {
  // Said before the Save dialog, not after a folder has been picked for it.
  if (!jobList().some((j) => j.state === "done" && j.approved)) {
    setLearnerError("Approve at least one visual first — only approved visuals go into a learner download.");
    return;
  }
  if (kind === "pdf" && location.protocol === "file:") {
    setLearnerError(
      "The PDF could not be made: it needs DescribeMe opened from a web address, such as joemartis.github.io/DescribeMe " +
        "or a local web server. Download HTML works either way."
    );
    return;
  }
  const batch = els.batchName.value.trim() || "Untitled batch";
  const fileStem = (stem) => (altText ? `${stem}-alt-text` : stem);
  const target = await askWhereToSave(`${fileStem(learnerStem(batch))}.${kind}`, kind);
  if (target === "cancelled") {
    setLearnerStatus("Not saved: the save was cancelled.");
    return;
  }
  setLearnerBusy(true);
  setLearnerError("");
  setLearnerStatus(kind === "pdf" ? "Preparing the PDF…" : "Preparing the HTML file…");
  try {
    const doc = await learnerDocument({ altText });
    if (!doc) {
      await discardSaveTarget(target);
      setLearnerStatus("");
      setLearnerError("Approve at least one visual first — only approved visuals go into a learner download.");
      return;
    }
    if (kind === "html") {
      const savedAs = await saveBlob(new Blob([doc.html], { type: "text/html;charset=utf-8" }), `${doc.stem}.html`, target);
      setLearnerStatus(`${target ? "Saved" : "Downloaded"} ${savedAs} — ${doc.total} visual${doc.total === 1 ? "" : "s"}.${learnerNotes(doc)}`);
      return;
    }
    // A page opened from a file on disk has no origin, and the browser will
    // not load a module, the typesetter's WebAssembly or its fonts for it —
    // the attempt fails with an error about base URLs that explains nothing.
    if (location.protocol === "file:") {
      throw new Error(
        "it needs DescribeMe opened from a web address, such as joemartis.github.io/DescribeMe or a local web " +
          "server — browsers do not let a page opened from a file on this computer load the typesetter. " +
          "Download HTML works either way."
      );
    }
    // Imported here and nowhere else: the typesetter is about 11 MB over the
    // network, and only someone who asks for a PDF should pay for it. An
    // absolute URL, not "./learner-pdf.mjs": a classic script's import() has
    // no base URL to resolve a relative one against in some contexts.
    const { learnerPdf } = await import(new URL("learner-pdf.mjs", document.baseURI).href);
    // Without its <style>: the PDF needs only the structure, and parsing an
    // inline stylesheet here is reported as a violation of this page's CSP
    // even though nothing is ever applied.
    const parsed = new DOMParser().parseFromString(doc.html.replace(/<style>[\s\S]*?<\/style>/, ""), "text/html");
    const { bytes, brokenEquations } = await learnerPdf(parsed, { onProgress: setLearnerStatus });
    const savedAs = await saveBlob(new Blob([bytes], { type: "application/pdf" }), `${fileStem(doc.stem)}.pdf`, target);
    const broken =
      brokenEquations > 0
        ? ` ${brokenEquations} equation${brokenEquations === 1 ? "" : "s"} could not be typeset and ${brokenEquations === 1 ? "appears" : "appear"} as ${brokenEquations === 1 ? "its" : "their"} spoken reading in italics — the HTML download has ${brokenEquations === 1 ? "it" : "them"} in full.`
        : "";
    setLearnerStatus(`${target ? "Saved" : "Downloaded"} ${savedAs} — ${doc.total} visual${doc.total === 1 ? "" : "s"}.${broken}${learnerNotes(doc)}`);
  } catch (err) {
    await discardSaveTarget(target);
    setLearnerStatus("");
    setLearnerError(`${kind === "pdf" ? "The PDF" : "The HTML file"} could not be made: ${(err && err.message) || err}`);
  } finally {
    setLearnerBusy(false);
  }
}

function openLearnerDialog() {
  const approved = jobList().filter((j) => j.state === "done" && j.approved).length;
  els.learnerCount.textContent = `${approved} approved visual${approved === 1 ? "" : "s"}, in rail order.`;
  setLearnerError("");
  if (!learnerBusy) setLearnerStatus("");
  els.learnerDialog.showModal();
}

// Behind a flag while it is tried out: the button appears only when the
// address carries ?learner-downloads (joemartis.github.io/DescribeMe/?learner-downloads).
// Hidden rather than disabled, so nobody else meets a control they cannot
// use. Nothing else changes without the flag — the PDF module and vendor/
// only ever load from the dialog this button opens.
const LEARNER_DOWNLOADS = new URLSearchParams(location.search).has("learner-downloads");
els.learnerBtn.hidden = !LEARNER_DOWNLOADS;

els.learnerBtn.addEventListener("click", openLearnerDialog);
els.learnerClose.addEventListener("click", () => els.learnerDialog.close());
els.learnerHtmlBtn.addEventListener("click", () => runLearnerDownload("html"));
els.learnerPdfBtn.addEventListener("click", () => runLearnerDownload("pdf"));
els.learnerPdfAltBtn.addEventListener("click", () => runLearnerDownload("pdf", { altText: true }));

// ---------- Verbosity display & version badge ----------

function updateVerbosityDisplay() {
  const verbosity = currentVerbosity();
  els.verbosityValue.textContent = verbosity.label;
  els.verbosityHint.textContent = verbosity.hint;
  els.verbosity.setAttribute("aria-valuetext", verbosity.label);
  annotateModelOptionsWithCostEstimates();
  // Both prompts, because there are two. This panel exists so someone whose
  // batch reads wrong can see why, and a slide in text/math mode is sent
  // something entirely different — showing only the description prompt would
  // send them looking for a cause that is not in the text they are reading.
  els.systemPromptPreview.textContent =
    // As most slides are sent it: with the slide before them, and the rules
    // for that, which are where "Same as the previous visual" comes from.
    `── DESCRIBING A VISUAL (verbosity: ${verbosity.label}) ──\n` +
    `A segment's first slide is sent this without the PREVIOUS VISUAL part.\n\n` +
    buildSystemPrompt(verbosity, "", false, true) +
    `\n\n\n── TEXT & MATH ONLY (verbosity does not apply) ──\n\n` +
    buildSystemPrompt(verbosity, "", true);
}

function annotateModelOptionsWithCostEstimates() {
  const verbosity = currentVerbosity();
  [...els.model.options].forEach((option) => {
    // Cache the pre-estimate label so repeated calls (verbosity changes)
    // don't keep appending onto the previous estimate.
    if (!option.dataset.baseLabel) option.dataset.baseLabel = option.textContent;
    const cost = estimateAverageSlideCostUsd(option.value, verbosity);
    if (cost == null) return;
    option.textContent = `${option.dataset.baseLabel} — est. ${formatUsd(cost)}/slide`;
  });
}

function renderVersionBadge() {
  // version.js (generated by a git pre-commit hook, see .githooks/pre-commit)
  // sets window.APP_VERSION to the release in VERSION, with the number of
  // commits since it after a third dot: 2.0, then 2.0.1, 2.0.2…
  // It won't exist for a fresh checkout that hasn't committed yet.
  const label = window.APP_VERSION ? `v${window.APP_VERSION}` : "dev";
  els.versionBadge.textContent = label;
  els.versionBadgeOnboard.textContent = label;
}

// ---------- Cameo ----------
// Five quick clicks on the header wordmark plays a short animation. Named
// blandly on purpose — finding it is the whole point. The container is
// aria-hidden with pointer-events: none, so it can never intercept a click,
// a tab stop, or a screen reader.
(() => {
  const cameo = document.getElementById("cameo");
  const brand = document.querySelector(".app-header .brand");
  if (!cameo || !brand) return;
  let clicks = 0;
  let lastClick = 0;
  brand.addEventListener("click", () => {
    const now = Date.now();
    clicks = now - lastClick < 1200 ? clicks + 1 : 1;
    lastClick = now;
    if (clicks < 5 || !cameo.hidden) return;
    clicks = 0;
    cameo.hidden = false;
    cameo.classList.add("is-up");
    cameo.addEventListener(
      "animationend",
      () => {
        cameo.classList.remove("is-up");
        cameo.hidden = true;
      },
      { once: true }
    );
  });
})();

// ---------- Projects (IndexedDB persistence) ----------
// Everything about the current batch — slide images (as the already-downscaled
// JPEG data URLs), descriptions, edits, history, approvals, the batch name —
// saved in this browser's IndexedDB so a batch can be reopened later.
// localStorage can't hold this (25 slides is ~10 MB of images, and a lecture
// can run to 75); IndexedDB's quota comfortably can.

const PROJECT_DB_NAME = "describeme";
const PROJECT_DB_VERSION = 1;
const PROJECT_STORE = "projects";

function openProjectDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(PROJECT_DB_NAME, PROJECT_DB_VERSION);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(PROJECT_STORE)) {
        req.result.createObjectStore(PROJECT_STORE, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Couldn't open project storage."));
  });
}

async function projectStoreRequest(mode, run) {
  const db = await openProjectDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(PROJECT_STORE, mode);
      const req = run(tx.objectStore(PROJECT_STORE));
      let result;
      req.onsuccess = () => {
        result = req.result;
      };
      req.onerror = () => reject(req.error || new Error("Project storage failed."));
      // Resolve on transaction commit, not request success: quota errors on
      // a put commonly surface at commit time, AFTER the request-level
      // success event — resolving early would announce "saved" for a write
      // that was then rolled back.
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error || new Error("Project storage was rolled back."));
      tx.onerror = () => reject(tx.error || new Error("Project storage failed."));
    });
  } finally {
    db.close();
  }
}

// ---------- Autosave: the current batch survives a reload ----------
// A shadow record in the same projects store, written debounced after every
// mutation and restored on load. Named projects stay explicit; this only
// protects against the accidental refresh that used to cost a whole
// review session.

const AUTOSAVE_ID = "__autosave";
// At most one write per this long, and never put off longer: a change starts
// the wait, and changes during it ride along with the write at its end.
const AUTOSAVE_DEBOUNCE_MS = 1500;
let autosaveTimer = null;
let autosaveDirty = false;
// How long the last write took. A folder of segments can hold hundreds of
// slides, and each write copies every image; the wait between writes grows
// with it, so saving never takes up much of the tab's time.
let lastAutosaveMs = 0;
// Writes are gated until the load-time restore attempt settles: init's
// first renderAll marks dirty with an EMPTY batch, and if the restore's
// read were slower than the debounce, that empty write would destroy the
// very record it was about to restore.
let autosaveReady = false;

/**
 * Whether the batch on screen has been written to a NAMED project since it
 * last changed — what the Save button's label and the New batch warning read.
 *
 * Derived from a signature rather than kept as a flag. A flag would have to
 * be cleared wherever the batch changes, and the honest place to do that is
 * markDirty(), which renderAll() calls on every render — so the flag would
 * be cleared by the very render that had just drawn "Saved", and go stale
 * one frame later. Comparing signatures cannot drift: it also correctly
 * reports "saved" if someone changes something and changes it back.
 *
 * Not the same question as autosaveDirty, which the autosave clears every
 * 1.5 seconds. That one says "the browser has a copy", which is nearly
 * always true and so is no help in deciding whether work is about to be lost.
 */
let savedSignature = null;

/**
 * Everything about the batch that a save would capture, cheaply.
 *
 * Deliberately not serializeProject() — that carries every slide's base64,
 * and this runs on every render. Descriptions are hashed rather than
 * included for the same reason; the hash is only ever compared against
 * another hash of the same function, so collisions cost a stale label, not
 * data.
 */
function batchSignature() {
  const parts = [els.batchName.value];
  for (const job of jobList()) {
    parts.push(
      [
        job.id,
        job.name,
        job.state,
        job.approved ? 1 : 0,
        job.edited ? 1 : 0,
        job.authored ? 1 : 0,
        job.textOnly ? 1 : 0,
        job.captureSeconds,
        hashString(job.resultHtml || ""),
        hashString(job.transcriptContext || ""),
        // A conversation is work too: without it a chat that changed no
        // description read as saved, and the shared folder skipped it.
        discussionMark(job),
        job.contextFrom && job.contextFrom.checked ? `${job.contextFrom.checked.image}|${job.contextFrom.checked.html}` : "",
      ].join("\u0001")
    );
  }
  return parts.join("\u0002");
}

/** How far a slide's conversation has got: messages are only ever added. */
function discussionMark(job) {
  const messages = job.discussion || [];
  const last = messages[messages.length - 1];
  return last ? `${messages.length}:${hashString(`${last.text}\u0003${last.revision ? last.revision.html : ""}`)}` : "0";
}

/** FNV-1a, 32-bit. Fast, and good enough to tell two descriptions apart. */
function hashString(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function isBatchSaved() {
  if (jobs.size === 0) return false;
  // A lecture open from the shared folder is saved when the folder has it.
  // savedSignature stays about the browser: a folder save setting it would
  // make a browser project read "Saved" while missing those edits.
  // A lecture that stopped saving because someone else saved is not saved,
  // whatever it last wrote.
  if (folderLecture) return !folderLecture.conflict && folderLecture.savedSignature === batchSignature();
  return savedSignature !== null && savedSignature === batchSignature();
}

function markDirty() {
  autosaveDirty = true;
  // Not restarted by each change. Restarting it waited for a pause of
  // AUTOSAVE_DEBOUNCE_MS, and a batch run, whose results arrive more often
  // than that, never gave one: nothing was saved until it ended, and a crash
  // before then lost the whole run.
  if (!autosaveTimer) autosaveTimer = setTimeout(writeAutosave, Math.max(AUTOSAVE_DEBOUNCE_MS, lastAutosaveMs * 4));
  // A lecture open from the shared folder saves there as you work, so a
  // hand-off never depends on someone remembering to press Save.
  if (folderLecture) scheduleFolderSave();
}

async function writeAutosave() {
  clearTimeout(autosaveTimer);
  autosaveTimer = null;
  if (!autosaveReady || !autosaveDirty) return;
  // Written during a batch too. This used to stand down while batchRunning,
  // on the theory that mid-batch state is churn and the final renderAll
  // would write the settled result — which meant every description that
  // landed before a reload, crash or closed tab was lost, minutes of API
  // spend included. A mid-batch snapshot is safe to restore: serializeProject
  // already records an in-flight slide as "pending", and the debounce keeps
  // a batch from writing more than once every 1.5 s.
  autosaveDirty = false;
  const record = {
    ...serializeProject(),
    id: AUTOSAVE_ID,
    // Which named project (if any) the batch was opened from / saved as,
    // so the association survives the reload too.
    projectId: currentProjectId,
    userNamed: els.batchName.dataset.userNamed === "1",
    // The shared-folder lecture this batch belongs to, and the save of it this
    // copy was built on — so a reload reconnects to the folder, and the
    // conflict check still knows whether someone else has saved since.
    // Or the reconnect still waiting on the folder's permission, so it is not
    // lost if the tab closes before anyone allows it.
    folderLecture: folderLecture
      ? { dir: folderLecture.dir, saveId: folderLecture.saveId, saved: folderLecture.savedSignature === batchSignature() }
      : pendingFolderRelink && { ...pendingFolderRelink, saved: relinkUnchanged(pendingFolderRelink) },
  };
  const started = performance.now();
  try {
    await projectStoreRequest("readwrite", (store) => store.put(record));
  } catch (_err) {
    // Best-effort by design: never interrupt real work over a failed
    // background save. An empty-jobs record doubles as "nothing to restore".
  }
  lastAutosaveMs = performance.now() - started;
}

// Flush on tab hide/close so the last action before closing is kept.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") writeAutosave();
});
window.addEventListener("pagehide", () => {
  // The page is going away: an edit still open in the editor is committed
  // first, or "everything is as you left it" would not include it. Not done
  // on visibilitychange — alt-tabbing away must not exit edit mode.
  if (editMode) {
    commitPendingEdit();
    autosaveDirty = true;
  }
  writeAutosave();
});

async function restoreAutosave() {
  try {
    let record;
    try {
      record = await projectStoreRequest("readonly", (store) => store.get(AUTOSAVE_ID));
    } catch (_err) {
      return; // no storage, no restore — same as before autosave existed
    }
    if (!record || !Array.isArray(record.jobs) || record.jobs.length === 0) return;
    if (jobs.size > 0) return; // the user already started something this load
    loadProjectRecord(record);
    // loadProjectRecord treats the record as a named project — undo the three
    // assumptions that don't hold for the shadow record.
    currentProjectId = record.projectId || null;
    // A restored autosave is recovered work, not saved work: it lives in one
    // browser under a name nobody chose, and the Save button has to keep
    // offering to make it a real project.
    savedSignature = null;
    // The linked project may have been deleted after this autosave was
    // written — a dangling id would make "Save current batch" silently
    // resurrect the deleted project.
    if (currentProjectId) {
      const exists = await projectStoreRequest("readonly", (store) =>
        store.get(currentProjectId)
      ).catch(() => null);
      if (!exists) currentProjectId = null;
    }
    if (record.userNamed !== true) delete els.batchName.dataset.userNamed;
    // Reconnected once the folder's permission is known (initSharedFolders).
    // What the batch was when restored goes with it: an edit made while the
    // folder waits for permission means the folder no longer has it all.
    if (record.folderLecture && typeof record.folderLecture.dir === "string") {
      pendingFolderRelink = { ...record.folderLecture, restoredSignature: batchSignature() };
    }
    setStatus("Restored your last session — everything is as you left it.");
  } finally {
    autosaveReady = true;
  }
}

/** Confirmations that fire while the projects dialog is open must land in
    an in-dialog live region — showModal() makes the page's main status line
    inert (unannounced) and the backdrop hides it visually. The page-level
    status is still set so the state is there after the dialog closes. */
function announceProjects(message) {
  els.projectsStatus.textContent = message;
  setStatus(message);
}

function setProjectsError(message) {
  els.projectsError.textContent = message;
  els.projectsError.hidden = !message;
}

function serializeProject() {
  return {
    id: currentProjectId || `project-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: els.batchName.value.trim() || "Untitled batch",
    savedAt: Date.now(),
    jobs: jobList().map((job) => ({
      name: job.name,
      // A slide caught mid-request goes back to pending — a restored project
      // has no request in flight to resume.
      state: job.state === "describing" ? "pending" : job.state,
      error: job.error,
      resultHtml: job.resultHtml,
      resultText: job.resultText,
      approved: job.approved,
      edited: job.edited,
      authored: !!job.authored,
      priorState: job.priorState || null,
      history: job.history,
      durationMs: job.durationMs,
      usedModel: job.usedModel,
      usage: job.usage || null,
      costUsd: Number.isFinite(job.costUsd) ? job.costUsd : null,
      costMeasured: !!job.costMeasured,
      dataUrl: job.previewDataUrl,
      mediaType: job.mediaType,
      width: job.width,
      height: job.height,
      resized: job.resized,
      recompressed: job.recompressed,
      originalWidth: job.originalWidth,
      originalHeight: job.originalHeight,
      originalBase64: job.originalBase64,
      originalMediaType: job.originalMediaType,
      videoName: job.videoName,
      folderName: job.folderName || null,
      captureSeconds: job.captureSeconds,
      slidePosition: Number.isInteger(job.slidePosition) ? job.slidePosition : null,
      textOnly: !!job.textOnly,
      truncated: !!job.truncated,
      transcriptContext: job.transcriptContext,
      mathWarning: typeof job.mathWarning === "string" ? job.mathWarning : null,
      contextFrom: job.contextFrom || null,
      sameAsPrevious: !!job.sameAsPrevious,
      discussion: Array.isArray(job.discussion) ? job.discussion : [],
    })),
  };
}

function storedWithoutReadings(html) {
  const fragment = sanitizeHtmlFragment(html);
  const holder = document.createElement("div");
  holder.appendChild(fragment.cloneNode(true));
  return { resultHtml: holder.innerHTML, resultText: domFragmentToText(fragment) };
}

function loadProjectRecord(record) {
  cancelDiscussion();
  jobs.clear();
  // Same reasoning as newBatch: the opened project's slides carry their own
  // excerpts; the session transcript belonged to whatever came before.
  workspaceTranscripts.clear();
  els.railList.replaceChildren();
  // Folded segments were the last batch's: one of the same name here would
  // open folded, with the slide shown in the pane hidden in the rail.
  collapsedSegments.clear();
  selectedJobId = null;
  editMode = null;

  for (const saved of record.jobs) {
    const job = {
      id: makeJobId(),
      attempt: 0,
      railEl: null,
      ...saved,
      // Saved before the "read as" line was dropped (see dropReadings in
      // sanitizeHtmlFragment). The store is not sanitized again on the way
      // back in, so it comes out here or it rides into the next export.
      ...(typeof saved.resultHtml === "string" && saved.resultHtml.includes("sr-note")
        ? storedWithoutReadings(saved.resultHtml)
        : {}),
      previewDataUrl: saved.dataUrl,
      // Only a base64-encoded image is a payload. The "anything after the
      // comma" version handed the placeholder SVG's percent-encoded markup to
      // the API as an image, and to atob at export time.
      base64: (() => {
        const m =
          typeof saved.dataUrl === "string"
            ? saved.dataUrl.match(/^data:image\/(?:png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/)
            : null;
        return m ? m[1] : null;
      })(),
    };
    delete job.dataUrl;
    jobs.set(job.id, job);
    createRailRow(job);
    if (!selectedJobId) selectedJobId = job.id;
  }

  els.batchName.value = record.name;
  els.batchName.dataset.userNamed = "1"; // don't auto-rename a named project
  currentProjectId = record.id;
  // What is on screen is exactly what is in the store, so nothing is at risk
  // until the next edit. Before renderAll, which reads it. The autosave
  // restore path below clears it again — a shadow record is not a project.
  savedSignature = batchSignature();
  renderAll();
}

async function saveCurrentProject() {
  if (jobs.size === 0) {
    reportProjectsProblem("Nothing to save yet — add some slides first.");
    return;
  }
  if (batchRunning) {
    reportProjectsProblem("Wait for the current batch to finish before saving.");
    return;
  }
  // What's saved must be what's on screen — including an unsaved edit.
  commitPendingEdit();
  setProjectsError("");
  const record = serializeProject();
  try {
    await projectStoreRequest("readwrite", (store) => store.put(record));
  } catch (err) {
    reportProjectsProblem(`Couldn't save: ${err.message || err}`);
    return;
  }
  currentProjectId = record.id;
  markDirty(); // refresh the autosave's link to this named project
  // The batch on screen is now exactly what is in the store. Taken after
  // commitPendingEdit and serializeProject above, so it describes what was
  // actually written.
  savedSignature = batchSignature();
  announceProjects(`Project "${record.name}" saved.`);
  await refreshProjectList();
  renderAll();
}

/**
 * A problem with saving or opening a project. The Projects dialog shows it,
 * and so does the workspace when that dialog is closed — the rail's Save
 * button can fail with the dialog shut, and an error written only inside a
 * closed dialog is an error nobody reads.
 */
function reportProjectsProblem(message) {
  setProjectsError(message);
  if (!els.projectsDialog.open) setError(message);
}

async function openProject(id) {
  if (batchRunning) {
    setProjectsError("Wait for the current batch to finish first.");
    return;
  }
  let record;
  try {
    record = await projectStoreRequest("readonly", (store) => store.get(id));
  } catch (err) {
    setProjectsError(`Couldn't open: ${err.message || err}`);
    return;
  }
  if (!record) {
    setProjectsError("That project is gone — it may have been deleted in another tab.");
    await refreshProjectList();
    return;
  }
  // Confirm whenever any batch is loaded — including re-opening the project
  // that's already open, which still discards unsaved changes made since the
  // last save (the id matching doesn't mean the content matches).
  if (jobs.size > 0) {
    const ok = window.confirm(
      "Opening a project replaces the current batch. Anything unsaved is lost. Continue?"
    );
    if (!ok) return;
  }
  leaveFolderLecture();
  loadProjectRecord(record);
  els.projectsDialog.close();
  setStatus(`Project "${record.name}" opened.`);
}

async function deleteProject(id, name) {
  const ok = window.confirm(`Delete the saved project "${name}"? This can't be undone.`);
  if (!ok) return;
  try {
    await projectStoreRequest("readwrite", (store) => store.delete(id));
  } catch (err) {
    setProjectsError(`Couldn't delete: ${err.message || err}`);
    return;
  }
  if (currentProjectId === id) {
    currentProjectId = null;
    markDirty(); // the autosave's stored link to this project is now stale
  }
  await refreshProjectList();
}

/**
 * Swaps a project row's name for an input, in place. Enter or leaving the
 * field commits; Escape cancels — with the default prevented, since inside a
 * modal dialog an unhandled Escape means "close the whole dialog", and
 * backing out of a rename should cost exactly one press, not the dialog.
 */
function beginProjectRename(record, nameEl, renameBtn) {
  const input = document.createElement("input");
  input.className = "input project-rename-input";
  input.value = record.name;
  input.setAttribute("aria-label", `New name for project ${record.name}`);
  renameBtn.hidden = true;

  let settled = false;
  const finish = async (commit) => {
    if (settled) return;
    settled = true;
    const newName = input.value.trim();
    if (commit && newName && newName !== record.name) {
      try {
        // Re-read rather than trusting the listing's copy — the record may
        // have been resaved since the list rendered, and putting a stale
        // copy back would quietly roll those slides over.
        const stored = await projectStoreRequest("readonly", (store) => store.get(record.id));
        if (stored) {
          stored.name = newName;
          // savedAt deliberately untouched: a rename is not new work, and
          // bumping it would reshuffle the list mid-click.
          await projectStoreRequest("readwrite", (store) => store.put(stored));
          // If this project is the open batch, the header must follow — and
          // stay followed across the autosave's reload restore.
          if (record.id === currentProjectId) {
            els.batchName.value = newName;
            els.batchName.dataset.userNamed = "1";
            markDirty();
          }
          announceProjects(`Renamed to "${newName}".`);
        }
      } catch (err) {
        setProjectsError(`Couldn't rename: ${err.message || err}`);
      }
    }
    refreshProjectList();
  };

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      finish(true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      finish(false);
    }
  });
  input.addEventListener("blur", () => finish(true));

  nameEl.replaceWith(input);
  input.focus();
  input.select();
}

async function refreshProjectList() {
  let records;
  try {
    records = await projectStoreRequest("readonly", (store) => store.getAll());
  } catch (err) {
    setProjectsError(`Couldn't read saved projects: ${err.message || err}`);
    return;
  }
  records = records.filter((r) => r.id !== AUTOSAVE_ID);
  records.sort((a, b) => b.savedAt - a.savedAt);

  els.projectList.replaceChildren();
  els.projectsEmpty.hidden = records.length > 0;

  for (const record of records) {
    const li = document.createElement("li");
    li.className = "project-row";

    const text = document.createElement("div");
    text.className = "project-text";
    const nameRow = document.createElement("div");
    nameRow.className = "project-name-row";
    const name = document.createElement("p");
    name.className = "project-name";
    name.textContent = record.name;
    const renameBtn = document.createElement("button");
    renameBtn.type = "button";
    renameBtn.className = "btn btn-icon project-rename";
    renameBtn.setAttribute("aria-label", `Rename project ${record.name}`);
    renameBtn.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"></path></svg>';
    renameBtn.addEventListener("click", () => beginProjectRename(record, name, renameBtn));
    nameRow.append(name, renameBtn);
    const meta = document.createElement("p");
    meta.className = "project-meta";
    const described = record.jobs.filter((j) => j.state === "done").length;
    const bits = [
      `${record.jobs.length} slide${record.jobs.length === 1 ? "" : "s"}`,
      `${described} described`,
      new Date(record.savedAt).toLocaleString(),
    ];
    if (record.id === currentProjectId) bits.push("open now");
    meta.textContent = bits.join(" · ");
    text.append(nameRow, meta);

    // Visible labels repeat identically on every row; the aria-label carries
    // the project name so a screen reader's button list isn't just
    // "Open, Open, Open".
    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "btn btn-small";
    openBtn.textContent = "Open";
    openBtn.setAttribute("aria-label", `Open project ${record.name}`);
    openBtn.addEventListener("click", () => openProject(record.id));

    const exportBtn = document.createElement("button");
    exportBtn.type = "button";
    exportBtn.className = "btn btn-small";
    exportBtn.textContent = "Export";
    exportBtn.setAttribute("aria-label", `Export project ${record.name}`);
    exportBtn.addEventListener("click", () => exportProjectRecord(record));

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "btn btn-small btn-ghost";
    deleteBtn.textContent = "Delete";
    deleteBtn.setAttribute("aria-label", `Delete project ${record.name}`);
    deleteBtn.addEventListener("click", () => deleteProject(record.id, record.name));

    li.append(text, openBtn, exportBtn);
    // Moving existing work into the shared folder, one project at a time.
    if (folderPermission === "granted") {
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "btn btn-small";
      copyBtn.textContent = "Copy to folder";
      copyBtn.setAttribute("aria-label", `Copy project ${record.name} to the shared folder`);
      copyBtn.addEventListener("click", () => copyProjectToFolder(record.id));
      li.append(copyBtn);
    }
    li.append(deleteBtn);
    els.projectList.appendChild(li);
  }
}

// --- Import / export: a project as a plain .json file, so a batch can move
// to another device or person. The export is just the stored record; the
// import treats the file as untrusted (anyone can hand-edit JSON, and "sent
// to someone else" is exactly the case where that matters) — every
// description is re-run through the same sanitizer as model output, and
// every field is validated rather than copied.

const PROJECT_FILE_FORMAT = "describeme-project";

async function exportProjectRecord(record) {
  if (saveInProgress) {
    announceProjects("Another file is still being saved. Export once it is done.");
    return;
  }
  saveInProgress = true;
  try {
    await exportProjectRecordNow(record);
  } finally {
    saveInProgress = false;
  }
}

async function exportProjectRecordNow(record) {
  const fileName = `${safeFileStem(record.name, new Set(), { keepDots: true })}.describeme.json`;
  const target = await askWhereToSave(fileName, "json");
  if (target === "cancelled") {
    announceProjects("Not exported: the save was cancelled.");
    return;
  }
  const payload = {
    format: PROJECT_FILE_FORMAT,
    version: 1,
    name: record.name,
    savedAt: record.savedAt,
    jobs: record.jobs,
  };
  const blob = new Blob([JSON.stringify(payload)], { type: "application/json" });
  try {
    const savedAs = await saveBlob(blob, fileName, target);
    announceProjects(`Exported "${record.name}" as a project file${target ? `, ${savedAs}` : ""}.`);
  } catch (err) {
    setProjectsError(`Couldn't save the project file: ${err.message || err}`);
  }
}

/** Validate + sanitize a parsed project file into a fresh storable record.
    Throws with a user-facing message on anything unusable. */
function importedProjectRecord(raw) {
  if (!raw || typeof raw !== "object" || raw.format !== PROJECT_FILE_FORMAT || !Array.isArray(raw.jobs)) {
    throw new Error("That doesn't look like a DescribeMe project file.");
  }
  if (raw.jobs.length === 0) throw new Error("That project file has no slides in it.");

  const VALID_STATES = new Set(["pending", "done", "error", "canceled", "invalid"]);
  const sanitizeToStored = (html) => {
    const fragment = sanitizeHtmlFragment(String(html || ""));
    const holder = document.createElement("div");
    holder.appendChild(fragment.cloneNode(true));
    return { html: holder.innerHTML, text: domFragmentToText(fragment) };
  };

  // A history entry is what Undo puts back, so what it carries besides the
  // words is kept too — checked like every other field here. Cut down to
  // {html, text}, undoing to a hand-written description restored the words
  // but not the fact a person wrote them (snapshotOf). This matters most for
  // shared-folder lectures, which come through here every time they open.
  // A key absent from the file stays absent: restoreSnapshot reads that as
  // "leave this alone", which is right for files from before it was saved.
  const historyEntry = (entry) => {
    const e = entry && typeof entry === "object" ? entry : {};
    const stored = sanitizeToStored(e.html);
    const kept = { html: stored.html, text: stored.text };
    if ("edited" in e) kept.edited = !!e.edited;
    if ("authored" in e) kept.authored = !!e.authored;
    if ("mathWarning" in e) kept.mathWarning = typeof e.mathWarning === "string" && e.mathWarning ? e.mathWarning : null;
    if ("truncated" in e) kept.truncated = !!e.truncated;
    if ("usedModel" in e) kept.usedModel = MODEL_LADDER.includes(e.usedModel) ? e.usedModel : null;
    if ("durationMs" in e) kept.durationMs = Number.isFinite(e.durationMs) ? e.durationMs : null;
    if ("usage" in e) Object.assign(kept, sanitizeSavedUsage(e));
    if ("contextFrom" in e) kept.contextFrom = validContextRecord(e.contextFrom);
    if ("sameAsPrevious" in e) kept.sameAsPrevious = !!e.sameAsPrevious;
    if ("textOnly" in e) kept.textOnly = !!e.textOnly;
    return kept;
  };

  const b64ok = (s) =>
    typeof s === "string" && s.length > 0 && s.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(s);
  const jobs = raw.jobs.map((saved, i) => {
    // The preview has to be a real, base64-encoded image: loadProjectRecord
    // takes the job's API payload from it. A slide without one used to get
    // a placeholder SVG, which then passed as base64 text — "runnable", so
    // Describe all sent it and got a 400; "approved", so Export tried to
    // decode it and died in atob with no message. It is an invalid slide.
    const dataUrlOk =
      typeof saved.dataUrl === "string" && /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(saved.dataUrl);
    const result = sanitizeToStored(saved.resultHtml);
    const state = !dataUrlOk ? "invalid" : VALID_STATES.has(saved.state) ? saved.state : "pending";
    const num = (v) => (Number.isFinite(v) ? v : null);
    // The original bytes ride along when they are usable — serializeProject
    // has always written them, but import used to drop them, so an exported
    // .zip of an imported project shipped the API-resized JPEG under the
    // original's name while the status line said "full resolution".
    const originalOk = b64ok(saved.originalBase64) && ACCEPTED_TYPES.includes(saved.originalMediaType);
    return {
      ...(originalOk ? { originalBase64: saved.originalBase64, originalMediaType: saved.originalMediaType } : {}),
      // Basename only: a project file is untrusted, and a name carrying a
      // directory or ".." would otherwise reach the export zip as a path.
      name:
        (typeof saved.name === "string" ? saved.name.split(/[\\/]/).pop().trim() : "") ||
        `Slide ${i + 1}`,
      state,
      error: !dataUrlOk
        ? "This slide's image data is missing from the project file, so there is nothing to describe or export."
        : typeof saved.error === "string"
          ? saved.error
          : null,
      resultHtml: result.html,
      resultText: result.text,
      approved: dataUrlOk && !!saved.approved && state === "done",
      edited: !!saved.edited,
      // Only meaningful on a description that exists — a "pending" slide
      // claiming to be hand-written would show the wrong pane. priorState is
      // deliberately not carried across: discardAuthoring falls back to
      // "pending", which is where an imported slide belongs anyway.
      authored: !!saved.authored && state === "done" && !!result.html,
      priorState: null,
      history: Array.isArray(saved.history) ? saved.history.map(historyEntry) : [],
      durationMs: num(saved.durationMs),
      usedModel: MODEL_LADDER.includes(saved.usedModel) ? saved.usedModel : null,
      // Token counts and a price, straight out of an untrusted file. They are
      // only ever displayed, never summed into the session ledger, but a
      // negative or non-numeric field would still render as nonsense — so
      // every one is checked, and a usage block missing any of them is
      // dropped whole rather than shown with holes in it.
      ...sanitizeSavedUsage(saved),
      dataUrl: dataUrlOk
        ? saved.dataUrl
        : "data:image/svg+xml;utf8," +
          encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>'),
      mediaType: ACCEPTED_TYPES.includes(saved.mediaType) ? saved.mediaType : "image/jpeg",
      width: num(saved.width),
      height: num(saved.height),
      resized: !!saved.resized,
      recompressed: !!saved.recompressed,
      originalWidth: num(saved.originalWidth),
      originalHeight: num(saved.originalHeight),
      videoName: typeof saved.videoName === "string" ? saved.videoName : null,
      folderName: typeof saved.folderName === "string" && saved.folderName ? saved.folderName : null,
      // num() maps a non-finite value to null, so a frame captured at 0:00
      // keeps its legitimate 0 while junk is discarded.
      captureSeconds: num(saved.captureSeconds),
      // A whole number or nothing: it only ever drives a sort, and a junk
      // value in a hand-edited file would put that slide anywhere.
      slidePosition:
        Number.isInteger(saved.slidePosition) && saved.slidePosition >= 0 ? saved.slidePosition : null,
      textOnly: !!saved.textOnly,
      truncated: !!saved.truncated,
      // Plain text sent to the API as context, never rendered as HTML — a
      // type check is the only sanitation it needs.
      transcriptContext:
        typeof saved.transcriptContext === "string" && saved.transcriptContext
          ? saved.transcriptContext
          : null,
      mathWarning: typeof saved.mathWarning === "string" && saved.mathWarning ? saved.mathWarning : null,
      contextFrom: validContextRecord(saved.contextFrom),
      sameAsPrevious: !!saved.sameAsPrevious,
      discussion: validDiscussion(saved.discussion, sanitizeToStored),
    };
  });

  return {
    // Always a fresh id — an import must never silently overwrite an existing
    // project that happens to share an id (e.g. re-importing your own export).
    id: `project-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : "Imported project",
    savedAt: Date.now(),
    jobs,
  };
}

async function importProjectFile(file) {
  setProjectsError("");
  let record;
  try {
    record = importedProjectRecord(JSON.parse(await file.text()));
  } catch (err) {
    setProjectsError(
      err instanceof SyntaxError
        ? "That file isn't valid JSON — is it really a DescribeMe project export?"
        : `Couldn't import: ${err.message || err}`
    );
    return;
  }
  try {
    await projectStoreRequest("readwrite", (store) => store.put(record));
  } catch (err) {
    setProjectsError(`Couldn't store the imported project: ${err.message || err}`);
    return;
  }
  announceProjects(`Imported "${record.name}" — it's in the list, ready to open.`);
  await refreshProjectList();
}

els.projectsBtn.addEventListener("click", async () => {
  setProjectsError("");
  els.projectsStatus.textContent = "";
  els.saveProjectHint.textContent =
    jobs.size === 0
      ? "Add slides to have something to save."
      : `Saves "${els.batchName.value.trim() || "Untitled batch"}" — ${jobs.size} slide${jobs.size === 1 ? "" : "s"} and every description.`;
  els.projectsDialog.showModal();
  // Side by side: the browser's list shouldn't wait on a folder of
  // online-only files.
  await Promise.all([SHARED_FOLDERS ? renderFolderSection() : null, refreshProjectList()]);
});
els.projectsClose.addEventListener("click", () => els.projectsDialog.close());
els.saveProjectBtn.addEventListener("click", saveCurrentProject);
els.importProjectInput.addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (file) await importProjectFile(file);
});

// ---------- Shared project folders ----------
//
// A lecture saved to a folder the team shares through a sync service —
// Dropbox, for the team this was built for — so it can be handed from one
// person to the next and is never lost with one browser's data. Chrome's File
// System Access API lets the page read and write a folder the user picks and
// allows; the sync service does the sharing. DescribeMe itself still sends
// nothing anywhere but each slide's request to the API.
//
// Behind the same ?learner-downloads flag as the learner downloads while it
// is tried out.
//
// A lecture is a subfolder:
//
//   <lecture>/project.json    descriptions, approvals, history — no images
//   <lecture>/images/<sha-256>.<ext>
//   <lecture>/in-use.json     who has it open, while they do
//
// Images are named by their content, so each is written once however often
// the lecture is saved, and one no longer referred to is removed after
// project.json is written. Everything read back goes through
// importedProjectRecord, as a project file does: a shared folder is exactly
// as untrusted as a file someone sends you.
//
// Hand-offs, not simultaneous editing, is the model. Two things keep a
// hand-off from going wrong: in-use.json says who has the lecture open and
// when they were last active, and every save writes a fresh saveId — a save
// that finds a saveId it did not write knows someone else saved in between,
// stops saving automatically, and asks before replacing their version.

const SHARED_FOLDERS = LEARNER_DOWNLOADS;
const FOLDER_PICKER_SUPPORTED = typeof window.showDirectoryPicker === "function";
const FOLDER_DB_NAME = "describeme-folder";
const FOLDER_DB_STORE = "handles";
const LECTURE_FILE = "project.json";
const IN_USE_FILE = "in-use.json";
const LECTURE_FORMAT = "describeme-lecture";
const FOLDER_SAVE_DEBOUNCE_MS = 2000;
const FOLDER_USER_KEY = "describeme.folderUserName";
// Which browser tab wrote an in-use note, so a tab only ever removes its own.
const FOLDER_SESSION = newSaveId();
const LECTURE_IMAGE_RE = /^images\/([0-9a-f]{64}\.(?:png|jpg|webp|gif))$/;
const EXT_FOR_TYPE = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const TYPE_FOR_EXT = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif" };

let folderSaveChain = Promise.resolve();

/** The folder's handle is kept in its own small database, so the choice
    survives a reload; Chrome re-asks for permission when it needs to. */
function folderHandleStore(mode, run) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(FOLDER_DB_NAME, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(FOLDER_DB_STORE);
    open.onerror = () => reject(open.error || new Error("Couldn't open folder storage."));
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(FOLDER_DB_STORE, mode);
      const req = run(tx.objectStore(FOLDER_DB_STORE));
      tx.oncomplete = () => {
        db.close();
        resolve(req.result);
      };
      tx.onabort = tx.onerror = () => {
        db.close();
        reject(tx.error || new Error("Folder storage failed."));
      };
    };
  });
}

async function folderAccess(handle, ask) {
  const opts = { mode: "readwrite" };
  try {
    let state = typeof handle.queryPermission === "function" ? await handle.queryPermission(opts) : "granted";
    if (state !== "granted" && ask && typeof handle.requestPermission === "function") {
      state = await handle.requestPermission(opts);
    }
    return state === "granted" ? "granted" : "prompt";
  } catch (_err) {
    return "prompt";
  }
}

function folderUserName() {
  try {
    return (localStorage.getItem(FOLDER_USER_KEY) || "").trim();
  } catch (_err) {
    return "";
  }
}

/** A lecture's folder name: the batch name, with the characters Windows and
    macOS refuse in a file name replaced. */
function lectureDirName(name) {
  const cleaned = String(name || "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .trim()
    .replace(/[. ]+$/, "")
    .slice(0, 80)
    .trim();
  return cleaned || "Untitled lecture";
}

function shortTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "an unknown time";
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : d.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

/** A JSON file's contents, or null when there is no such file. Anything else
    — a file Dropbox has not finished bringing down, one damaged, a read that
    failed — throws: "can't read it now" is not "it isn't there". */
async function readJsonFile(dir, name) {
  let handle;
  try {
    handle = await dir.getFileHandle(name);
  } catch (err) {
    if (err && (err.name === "NotFoundError" || err.name === "TypeMismatchError")) return null;
    throw err;
  }
  return JSON.parse(await (await handle.getFile()).text());
}

async function writeFolderFile(dir, name, data) {
  const handle = await dir.getFileHandle(name, { create: true });
  // createWritable writes to a temporary file that replaces this one only on
  // close(), so a half-written project.json is never what a teammate reads.
  const writable = await handle.createWritable();
  await writable.write(data);
  await writable.close();
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function newSaveId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// The save chain. Each save this browser makes is recorded with the save it
// was built on. "Has anyone else saved since I last did?" is then "does the
// save on disk descend, through this browser's own saves, from the one this
// tab last saw?" — not just "is it the one this tab last saw". That matters
// because a tab can be a save behind its own work: the autosave copy a reload
// or a reopened tab restores from can lag a folder save by a moment, and the
// last save before a tab closes is made after that copy is written. Those
// saves sit on the same line and are no one else's. Another tab's save, built
// on something this tab never saw, is on a different branch, and a
// teammate's isn't in the chain at all — both are reported, never replaced
// unasked.
const FOLDER_SAVE_PARENTS_KEY = "describeme.folderSaveParents";
const FOLDER_SAVE_PARENTS_KEPT = 300;

function readSaveParents() {
  try {
    const map = JSON.parse(localStorage.getItem(FOLDER_SAVE_PARENTS_KEY) || "{}");
    return map && typeof map === "object" ? map : {};
  } catch (_err) {
    return {};
  }
}

function rememberOwnSave(saveId, parentId) {
  try {
    const map = readSaveParents();
    // Which tab made it, as well as what it was built on — see savedOnTopOf.
    map[saveId] = { parent: parentId || null, tab: FOLDER_SESSION };
    const ids = Object.keys(map); // insertion order: oldest first
    for (const id of ids.slice(0, Math.max(0, ids.length - FOLDER_SAVE_PARENTS_KEPT))) delete map[id];
    localStorage.setItem(FOLDER_SAVE_PARENTS_KEY, JSON.stringify(map));
  } catch (_err) {
    // Not remembered: the worst case is being asked about our own save.
  }
}

/**
 * Whether `diskId` is `baseId`, or was built on it by saves of this browser's
 * that are this tab's own work. Every save on the way down must have been
 * made by this tab, or by one of this browser's tabs that has since closed —
 * a closed tab's last saves are the same person carrying on. A save made by
 * another tab that is still open is someone else's, just as a teammate's is.
 */
function savedOnTopOf(diskId, baseId) {
  const parents = readSaveParents();
  let id = diskId;
  for (let i = 0; i <= FOLDER_SAVE_PARENTS_KEPT; i += 1) {
    if (id === baseId) return true;
    if (!Object.prototype.hasOwnProperty.call(parents, id)) return false;
    const entry = parents[id];
    // Entries written before tabs were recorded hold the parent alone.
    const save = entry && typeof entry === "object" ? entry : { parent: entry, tab: null };
    if (save.tab && save.tab !== FOLDER_SESSION && tabIsOpen(save.tab)) return false;
    id = save.parent;
  }
  return false;
}

// This browser's open tabs. Each holds a Web Lock named for it for as long as
// it is open; the browser lets go when the tab closes or crashes, however busy
// or throttled the tab was. refreshOpenTabs asks which are held, before any
// check that depends on it. Without Web Locks, other tabs are taken for
// closed: a teammate's save is still told apart, just not another tab's.
const TAB_LOCK_PREFIX = "describeme-tab:";
let liveTabs = new Set();

function holdTabLock() {
  if (!navigator.locks) return;
  navigator.locks.request(TAB_LOCK_PREFIX + FOLDER_SESSION, () => new Promise(() => {})).catch(() => {});
}

async function refreshOpenTabs() {
  if (!navigator.locks) return;
  try {
    const { held = [] } = await navigator.locks.query();
    liveTabs = new Set(
      held
        .map((lock) => lock.name)
        .filter((name) => typeof name === "string" && name.startsWith(TAB_LOCK_PREFIX))
        .map((name) => name.slice(TAB_LOCK_PREFIX.length))
    );
  } catch (_err) {
    // As last known.
  }
}

function tabIsOpen(tab) {
  return tab === FOLDER_SESSION || liveTabs.has(tab);
}

// Which browser wrote an in-use note. A note this browser left behind — kept
// on purpose when a tab closed with edits not yet in the folder — is not a
// teammate's, and opening the lecture again should not warn about it.
const FOLDER_BROWSER_KEY = "describeme.folderBrowserId";

function folderBrowserId() {
  try {
    let id = localStorage.getItem(FOLDER_BROWSER_KEY);
    if (!id) {
      id = newSaveId();
      localStorage.setItem(FOLDER_BROWSER_KEY, id);
    }
    return id;
  } catch (_err) {
    return FOLDER_SESSION;
  }
}

function noteFromThisBrowser(note) {
  return !!note && note.browser === folderBrowserId();
}

/** Someone else's note: a teammate's, or another tab of this browser that is
    still open. This browser's notes from tabs since closed are not. Call
    refreshOpenTabs first. */
function othersNote(note) {
  if (!note || note.session === FOLDER_SESSION) return false;
  if (!noteFromThisBrowser(note)) return true;
  return tabIsOpen(note.session);
}

/** Who a note says has the lecture open, in words. */
function noteHolder(note) {
  return noteFromThisBrowser(note) ? "Another tab in this browser" : note.by;
}

// ---- in-use notes ----

async function readInUse(dir) {
  try {
    const note = await readJsonFile(dir, IN_USE_FILE);
    return note && typeof note.by === "string" ? note : null;
  } catch (_err) {
    return null;
  }
}

// Note writes and removals run one at a time, in order. Re-opening the lecture
// just left would otherwise race the old note's removal (a read, then a
// remove) against the new note's write, and could delete the new one.
let inUseChain = Promise.resolve();

function queueInUse(task) {
  inUseChain = inUseChain.then(task).catch(() => {});
  return inUseChain;
}

/** Each opening of a lecture gets its own openId, so removing the note for
    one opening never removes the note a later opening wrote. */
function markInUse(lecture) {
  return queueInUse(() =>
    writeFolderFile(
      lecture.handle,
      IN_USE_FILE,
      JSON.stringify({
        by: folderUserName() || "Someone",
        browser: folderBrowserId(),
        session: FOLDER_SESSION,
        open: lecture.openId,
        since: lecture.since,
        active: new Date().toISOString(),
      })
    )
  );
}

function clearInUse(lecture) {
  return queueInUse(async () => {
    const note = await readInUse(lecture.handle);
    if (note && note.session === FOLDER_SESSION && note.open === lecture.openId) {
      await lecture.handle.removeEntry(IN_USE_FILE);
    }
  });
}

/** A folder lecture's record of being open here. */
function openedLecture(dirName, handle, saveId, savedSignature) {
  return { dir: dirName, handle, saveId, conflict: false, since: new Date().toISOString(), openId: newSaveId(), savedSignature };
}

/** The batch on screen stops being the folder's lecture: the note saying it
    is open here goes, and nothing more saves there. The batch itself stays. */
function leaveFolderLecture() {
  // A reconnect still waiting for permission belonged to the batch being
  // replaced; left pending, it would attach whatever is open by then.
  pendingFolderRelink = null;
  if (!folderLecture) return;
  const leaving = folderLecture;
  // An edit still waiting for the next save goes to the folder first,
  // as on leaving the tab — taken now, before the batch is replaced.
  const flushOf = folderBehind() ? { lecture: leaving, record: serializeProject(), signature: batchSignature() } : null;
  folderLecture = null;
  cancelFolderSave();
  imageNameCache.clear();
  if (flushOf) saveFolderLecture({ flushOf }).then(() => clearInUse(leaving));
  else clearInUse(leaving);
}

// ---- reading and writing a lecture ----

// An image's file name, by its base64, for the lecture open from the folder.
// A save then hashes only images it has not met before: a 75-slide lecture
// saving every couple of seconds while descriptions arrive would otherwise
// decode and hash every image each time. Each save trims it to the images it
// used, and leaving the lecture empties it, so it holds the open lecture's
// current images and nothing else.
const imageNameCache = new Map();

/** project.json and the images it refers to, from a serialized project.
    cached: use and keep imageNameCache — for the lecture open here only. */
async function writeLecture(dir, record, saveId, { cached = false, fresh = false } = {}) {
  // fresh: the first save of a new lecture. If it fails part-way, the images
  // it managed to write are removed again, so the folder is left as empty as
  // it was found and the next attempt can use it.
  if (fresh) {
    const wrote = [];
    try {
      return await writeLectureFiles(dir, record, saveId, { cached, wrote });
    } catch (err) {
      try {
        const imagesDir = await dir.getDirectoryHandle("images");
        for (const name of wrote) await imagesDir.removeEntry(name).catch(() => {});
        let empty = true;
        for await (const _entry of imagesDir.keys()) {
          empty = false;
          break;
        }
        if (empty) await dir.removeEntry("images").catch(() => {});
      } catch (_err) {
        // Nothing to take back.
      }
      throw err;
    }
  }
  return writeLectureFiles(dir, record, saveId, { cached, wrote: null });
}

async function writeLectureFiles(dir, record, saveId, { cached, wrote }) {
  const imagesDir = await dir.getDirectoryHandle("images", { create: true });
  const present = new Set();
  for await (const [name, handle] of imagesDir.entries()) if (handle.kind === "file") present.add(name);
  const used = new Set();
  const usedSources = new Set();
  const put = async (base64, mediaType) => {
    const ext = EXT_FOR_TYPE[mediaType];
    if (!ext || !base64) return null;
    let name = cached ? imageNameCache.get(base64) : undefined;
    let bytes = null;
    if (!name) {
      bytes = base64ToBytes(base64);
      name = `${await sha256Hex(bytes)}.${ext}`;
      if (cached) imageNameCache.set(base64, name);
    }
    if (cached) usedSources.add(base64);
    used.add(name);
    if (!present.has(name)) {
      await writeFolderFile(imagesDir, name, bytes || base64ToBytes(base64));
      present.add(name);
      if (wrote) wrote.push(name);
    }
    return `images/${name}`;
  };

  const jobsOut = [];
  for (const job of record.jobs) {
    const { dataUrl, originalBase64, ...rest } = job;
    const out = { ...rest };
    const m = typeof dataUrl === "string" ? dataUrl.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,(.+)$/) : null;
    if (m) {
      out.imageFile = await put(m[2], m[1]);
      out.mediaType = m[1];
    }
    if (originalBase64 && job.originalMediaType) out.originalFile = await put(originalBase64, job.originalMediaType);
    jobsOut.push(out);
  }

  const lecture = {
    format: LECTURE_FORMAT,
    version: 1,
    name: record.name,
    savedAt: Date.now(),
    savedBy: folderUserName() || null,
    saveId,
    jobs: jobsOut,
  };
  await writeFolderFile(dir, LECTURE_FILE, JSON.stringify(lecture, null, 1));
  // Only now that project.json no longer refers to them.
  for (const name of present) {
    if (!used.has(name)) await imagesDir.removeEntry(name).catch(() => {});
  }
  if (cached) {
    for (const source of imageNameCache.keys()) if (!usedSources.has(source)) imageNameCache.delete(source);
  }
}

/** A lecture back as a project record, through the project-file importer. */
async function readLecture(dir) {
  const raw = await readJsonFile(dir, LECTURE_FILE);
  if (!raw || raw.format !== LECTURE_FORMAT || !Array.isArray(raw.jobs)) {
    throw new Error("its project.json isn't a DescribeMe lecture");
  }
  let imagesDir = null;
  try {
    imagesDir = await dir.getDirectoryHandle("images");
  } catch (_err) {
    imagesDir = null;
  }
  // Only a path of the exact shape this code writes is followed — never a
  // name that could reach outside images/.
  const image = async (path) => {
    const m = typeof path === "string" ? path.match(LECTURE_IMAGE_RE) : null;
    if (!m || !imagesDir) return null;
    try {
      const file = await (await imagesDir.getFileHandle(m[1])).getFile();
      return { base64: bytesToBase64(new Uint8Array(await file.arrayBuffer())), type: TYPE_FOR_EXT[m[1].split(".").pop()] };
    } catch (_err) {
      return null;
    }
  };
  // Every image at once: kept online-only by Dropbox, each read is a download,
  // and a 75-slide lecture with originals is 150 of them.
  let missing = 0;
  const jobsIn = await Promise.all(
    raw.jobs.map(async (job) => {
      const { imageFile, originalFile, ...rest } = job && typeof job === "object" ? job : {};
      const [preview, original] = await Promise.all([image(imageFile), image(originalFile)]);
      if ((imageFile && !preview) || (originalFile && !original)) missing += 1;
      return {
        ...rest,
        dataUrl: preview ? `data:${preview.type};base64,${preview.base64}` : null,
        mediaType: preview ? preview.type : rest.mediaType,
        ...(original ? { originalBase64: original.base64, originalMediaType: original.type } : {}),
      };
    })
  );
  const record = importedProjectRecord({ format: PROJECT_FILE_FORMAT, version: 1, name: raw.name, savedAt: raw.savedAt, jobs: jobsIn });
  return { record, saveId: typeof raw.saveId === "string" ? raw.saveId : null, missing };
}

// ---- saving ----

function setFolderError(message) {
  els.folderError.textContent = message;
  els.folderError.hidden = !message;
}

/** In the dialog when it is open, on the page's error line when it is not —
    most folder saves happen with the dialog closed. */
function reportFolderProblem(message) {
  setFolderError(message);
  if (!els.projectsDialog.open) setError(message);
}

function announceFolder(message) {
  els.folderStatus.textContent = message;
  setStatus(message);
}

/** A folder save in `ms`, unless one is already waiting. Like the autosave,
    not put off by each change: results arriving every second during a
    batch run would otherwise keep the lecture from saving until it ended. */
function scheduleFolderSave(ms = FOLDER_SAVE_DEBOUNCE_MS) {
  if (folderSaveTimer) return;
  folderSaveTimer = setTimeout(() => {
    folderSaveTimer = null;
    saveFolderLecture();
  }, ms);
}

function cancelFolderSave() {
  clearTimeout(folderSaveTimer);
  folderSaveTimer = null;
}

/** One save at a time, in order: two overlapping writes of the same lecture
    could leave project.json from one and its images from the other. */
function saveFolderLecture(opts = {}) {
  const run = folderSaveChain.then(() => saveFolderLectureNow(opts));
  folderSaveChain = run.catch(() => {});
  return run.catch(() => false);
}

/** Resolves true once the folder holds the batch as it stood when the save
    began, false when nothing was written. flushOf: { lecture, record,
    signature } — the last edits of a lecture just left, saved to it although
    it is no longer the one on screen. */
async function saveFolderLectureNow({ explicit = false, flushOf = null } = {}) {
  if (!flushOf) cancelFolderSave();
  const lecture = flushOf ? flushOf.lecture : folderLecture;
  if (!lecture || folderPermission !== "granted") return false;
  if (!flushOf) {
    if (jobs.size === 0) return false;
    if (!explicit && (lecture.conflict || lecture.savedSignature === batchSignature())) return false;
    if (explicit) commitPendingEdit();
  }
  const name = flushOf ? flushOf.record.name : null;

  // Has anyone else saved since this tab last did?
  let onDisk = null;
  let unreadable = false;
  try {
    onDisk = await readJsonFile(lecture.handle, LECTURE_FILE);
  } catch (_err) {
    unreadable = true;
  }
  await refreshOpenTabs();
  // That read can take a while (a Dropbox file kept online-only), and the
  // batch on screen may have changed lecture or been cleared meanwhile.
  // Whatever is on screen now is not this lecture's to write.
  if (!flushOf && (folderLecture !== lecture || jobs.size === 0)) return false;
  // There, but not readable now — most likely Dropbox still bringing down a
  // teammate's newer save. It may be theirs, so it is not replaced unasked.
  if (unreadable) {
    const what = `The shared folder's copy of "${name || lecture.dir}" can't be read right now`;
    if (explicit && window.confirm(`${what} — Dropbox may still be bringing down someone's newer save. Replace it with yours?`)) {
      // On, as asked.
    } else {
      if (flushOf) reportFolderProblem(`${what}, so your last changes to it were not saved there.`);
      else if (explicit) reportFolderProblem(`${what}, so it was not replaced. DescribeMe will try again shortly.`);
      if (!flushOf) {
        cancelFolderSave();
        scheduleFolderSave(FOLDER_SAVE_DEBOUNCE_MS * 3);
      }
      return false;
    }
  }
  if (onDisk && typeof onDisk.saveId === "string" && !savedOnTopOf(onDisk.saveId, lecture.saveId)) {
    const who = typeof onDisk.savedBy === "string" && onDisk.savedBy ? onDisk.savedBy : "Someone else";
    const when = shortTime(onDisk.savedAt);
    const title = onDisk.name || lecture.dir;
    const replace =
      explicit && window.confirm(`${who} saved "${title}" to the shared folder at ${when}, after you opened it. Replace their version with yours?`);
    if (!replace) {
      lecture.conflict = true;
      reportFolderProblem(
        flushOf
          ? `${who} saved "${title}" to the shared folder at ${when}, after you opened it, so your last changes to it were not saved there.`
          : `${who} saved "${title}" to the shared folder at ${when}, after you opened it, so your changes are not being saved there. ` +
              "Open it again from Projects to get their version, or select Save to replace it with yours."
      );
      renderAll();
      return false;
    }
  }

  // Taken synchronously, with nothing awaited between the check above and
  // here: what is serialized is this lecture's batch.
  const signature = flushOf ? flushOf.signature : batchSignature();
  const record = flushOf ? flushOf.record : serializeProject();
  const saveId = newSaveId();
  // Before the write, so a reload part-way through still knows it as ours.
  rememberOwnSave(saveId, lecture.saveId);
  try {
    // imageNameCache is the lecture on screen's; a lecture left has no cache.
    await writeLecture(lecture.handle, record, saveId, {
      cached: !flushOf,
      fresh: lecture.saveId === null && !onDisk && !unreadable,
    });
  } catch (err) {
    reportFolderProblem(`Couldn't save to the shared folder: ${(err && err.message) || err}`);
    return false;
  }
  lecture.saveId = saveId;
  lecture.conflict = false;
  lecture.savedSignature = signature;
  if (flushOf || folderLecture !== lecture) return true; // written; another lecture is open now
  markInUse(lecture);
  if (explicit) {
    setFolderError("");
    setError("");
    announceFolder(`Saved "${record.name}" to the shared folder.`);
  }
  renderAll(); // the Save button's label — and the autosave's copy of the new saveId
  return true;
}

// ---- the Projects dialog's folder section ----

async function chooseProjectFolder() {
  setFolderError("");
  let handle;
  try {
    handle = await window.showDirectoryPicker({ id: "describeme-projects", mode: "readwrite" });
  } catch (err) {
    if (err && err.name === "AbortError") return; // the picker was closed
    setFolderError(`Couldn't use that folder: ${(err && err.message) || err}`);
    return;
  }
  if ((await folderAccess(handle, true)) !== "granted") {
    setFolderError("DescribeMe needs permission to save in that folder.");
    return;
  }
  // Picking the folder already in use (to grant permission again, say) keeps
  // the lecture open from it. Any other folder: a lecture open from the
  // previous one is not in it. Whatever that one is still missing goes to it
  // first, as on leaving the tab.
  const same = !!projectFolder && (await handle.isSameEntry(projectFolder).catch(() => false));
  if (!same) {
    if (folderBehind()) await saveFolderLecture();
    leaveFolderLecture();
  }
  projectFolder = handle;
  folderPermission = "granted";
  try {
    await folderHandleStore("readwrite", (store) => store.put(handle, "projects"));
  } catch (_err) {
    // Still usable for this session; it just won't be remembered.
  }
  // A reconnect that was waiting on this folder's permission can go ahead.
  if (same) await relinkFolderLecture();
  announceFolder(`Using the folder "${handle.name}".`);
  await renderFolderSection();
  await refreshProjectList();
  renderAll();
}

async function allowProjectFolder() {
  if (!projectFolder) return;
  setFolderError("");
  folderPermission = await folderAccess(projectFolder, true);
  if (folderPermission === "granted") await relinkFolderLecture();
  await renderFolderSection();
  await refreshProjectList();
  renderAll();
}

async function renderFolderSection() {
  els.folderSection.hidden = false;
  const ready = folderPermission === "granted";
  els.chooseFolderBtn.textContent = projectFolder ? "Change folder" : "Choose projects folder";
  els.chooseFolderBtn.disabled = !FOLDER_PICKER_SUPPORTED;
  els.allowFolderBtn.hidden = !(projectFolder && folderPermission === "prompt");
  if (projectFolder) els.allowFolderBtn.textContent = `Allow access to "${projectFolder.name}"`;
  els.folderStateText.textContent = !FOLDER_PICKER_SUPPORTED
    ? "This browser can't use a shared folder. Use Chrome or Edge on a computer."
    : !projectFolder
      ? ""
      : ready
        ? `Using "${projectFolder.name}".`
        : `Chrome needs your permission again to use "${projectFolder.name}".`;
  els.folderReady.hidden = !ready;
  if (!ready) return;

  els.folderUserName.value = folderUserName();
  const batch = els.batchName.value.trim() || "Untitled batch";
  els.saveToFolderBtn.disabled = jobs.size === 0 || batchRunning;
  els.saveToFolderBtn.textContent = folderLecture ? "Save to folder now" : "Save current batch to folder";
  els.saveToFolderHint.textContent =
    jobs.size === 0
      ? "Add slides to have something to save."
      : folderLecture
        ? `"${batch}" is open from the folder and saves there as you work.`
        : `Saves "${batch}" as a new lecture in the folder.`;
  await refreshFolderList();
}

async function refreshFolderList() {
  const dirs = [];
  try {
    for await (const [dirName, handle] of projectFolder.entries()) {
      if (handle.kind === "directory") dirs.push([dirName, handle]);
    }
  } catch (err) {
    setFolderError(`Couldn't read the folder: ${(err && err.message) || err}`);
    return;
  }
  // All at once: lectures kept online-only by Dropbox each download on first
  // read, and one after another the dialog would wait on every one in turn.
  const summaries = await Promise.all(
    dirs.map(async ([dirName, handle]) => {
      let raw = null;
      try {
        raw = await readJsonFile(handle, LECTURE_FILE);
      } catch (_err) {
        raw = { unreadable: true };
      }
      if (!raw) return null; // a folder that isn't a lecture
      const jobsList = Array.isArray(raw.jobs) ? raw.jobs : [];
      return {
        dirName,
        name: typeof raw.name === "string" && raw.name ? raw.name : dirName,
        unreadable: !!raw.unreadable || raw.format !== LECTURE_FORMAT,
        savedAt: Number(raw.savedAt) || 0,
        savedBy: typeof raw.savedBy === "string" ? raw.savedBy : "",
        slides: jobsList.length,
        described: jobsList.filter((j) => j && j.state === "done").length,
        inUse: await readInUse(handle),
      };
    })
  );
  const lectures = summaries.filter(Boolean);
  lectures.sort((a, b) => b.savedAt - a.savedAt);
  await refreshOpenTabs();

  els.folderList.replaceChildren();
  els.folderEmpty.hidden = lectures.length > 0;
  for (const lecture of lectures) {
    const li = document.createElement("li");
    li.className = "project-row";
    const text = document.createElement("div");
    text.className = "project-text";
    const name = document.createElement("p");
    name.className = "project-name";
    name.textContent = lecture.name;
    const meta = document.createElement("p");
    meta.className = "project-meta";
    const openHere = folderLecture && folderLecture.dir === lecture.dirName;
    const bits = lecture.unreadable
      ? ["Can't be read — its project.json is damaged or from something else"]
      : [
          `${lecture.slides} slide${lecture.slides === 1 ? "" : "s"}`,
          `${lecture.described} described`,
          `saved ${shortTime(lecture.savedAt)}${lecture.savedBy ? ` by ${lecture.savedBy}` : ""}`,
        ];
    if (openHere) bits.push("open now");
    else if (othersNote(lecture.inUse)) {
      const where = noteFromThisBrowser(lecture.inUse) ? "open in another tab" : `open by ${lecture.inUse.by}`;
      bits.push(`${where}, last active ${shortTime(lecture.inUse.active)}`);
    }
    meta.textContent = bits.join(" · ");
    text.append(name, meta);
    li.append(text);
    if (!lecture.unreadable) {
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "btn btn-small";
      openBtn.textContent = "Open";
      openBtn.setAttribute("aria-label", `Open lecture ${lecture.name} from the shared folder`);
      openBtn.addEventListener("click", () => openFolderLecture(lecture.dirName));
      li.append(openBtn);
    }
    els.folderList.appendChild(li);
  }
}

async function openFolderLecture(dirName) {
  setFolderError("");
  if (batchRunning) {
    setFolderError("Wait for the current batch to finish first.");
    return;
  }
  // The lecture open now gets its last edits before anything is read — it
  // may be the very one being opened again.
  if (folderBehind()) await saveFolderLecture();
  let dir;
  try {
    dir = await projectFolder.getDirectoryHandle(dirName);
  } catch (_err) {
    setFolderError(`"${dirName}" is no longer in the folder.`);
    await refreshFolderList();
    return;
  }
  const note = await readInUse(dir);
  await refreshOpenTabs();
  if (othersNote(note)) {
    const ok = window.confirm(
      `${noteHolder(note)} has this lecture open (since ${shortTime(note.since)}, last active ${shortTime(note.active)}). ` +
        "If they are still working on it, wait for them to finish, or one of you may replace the other's work. Open it anyway?"
    );
    if (!ok) return;
  }
  let loaded;
  try {
    loaded = await readLecture(dir);
  } catch (err) {
    setFolderError(`Couldn't open "${dirName}": ${(err && err.message) || err}`);
    return;
  }
  // project.json can arrive before its images do — Dropbox brings a folder
  // down file by file. Opened like that, those slides would load as invalid,
  // and the first save would write them back as invalid and delete the very
  // images still arriving. So not without asking, and saying why.
  if (loaded.missing > 0) {
    const ok = window.confirm(
      `${loaded.missing} slide${loaded.missing === 1 ? "'s" : "s'"} images aren't in the folder yet. If Dropbox is still bringing this lecture down, ` +
        "cancel and try again in a moment. Open it anyway? Those slides will show as missing, and saving will drop their images for good."
    );
    if (!ok) {
      setFolderError(`Not opened: some of "${dirName}"'s images aren't in the folder yet.`);
      return;
    }
  }
  if (jobs.size > 0) {
    const ok = window.confirm("Opening a lecture replaces the current batch. Anything unsaved is lost. Continue?");
    if (!ok) return;
  }
  leaveFolderLecture();
  loadProjectRecord(loaded.record);
  currentProjectId = null; // a folder lecture, not a browser project
  savedSignature = null; // ...and so not saved in the browser either
  folderLecture = openedLecture(dirName, dir, loaded.saveId, batchSignature());
  markInUse(folderLecture);
  els.projectsDialog.close();
  setError("");
  setStatus(`Opened "${loaded.record.name}" from the shared folder. It saves there as you work.`);
  renderAll();
}

/** The current batch, as a new lecture in the folder. */
async function saveBatchToFolder() {
  setFolderError("");
  if (folderLecture) {
    await saveFolderLecture({ explicit: true });
    await renderFolderSection();
    return;
  }
  if (jobs.size === 0 || batchRunning) return;
  const target = await newLectureDir(els.batchName.value);
  if (target.error) {
    setFolderError(`${target.error} Rename this batch first, or open that lecture instead.`);
    return;
  }
  // Kept to put back if the save fails, so the batch stays linked to the
  // browser project it came from and the next browser save updates it.
  const before = { projectId: currentProjectId, signature: savedSignature };
  currentProjectId = null;
  const lecture = openedLecture(target.dirName, target.dir, null, null);
  folderLecture = lecture;
  const saved = await saveFolderLecture({ explicit: true });
  if (saved) {
    savedSignature = null; // a folder lecture now, not a browser project
  } else {
    // Nothing reached the folder: the batch is not a lecture after all, and
    // a folder this save made is not left behind to block the next try.
    if (folderLecture === lecture) {
      folderLecture = null;
      currentProjectId = before.projectId;
      savedSignature = before.signature;
    }
    if (target.created) await discardLectureDir(target.dirName);
    renderAll();
  }
  await renderFolderSection();
  await refreshProjectList();
}

/**
 * A folder for a new lecture: { dir, dirName, created }, or { error } when the
 * name is taken. Only an EMPTY folder of that name is used. One that holds
 * anything is refused, project.json or not: a teammate's lecture can arrive
 * through Dropbox images first and project.json last, and saving into it
 * would replace their project.json and delete their images.
 */
async function newLectureDir(name) {
  const dirName = lectureDirName(name);
  let existing = null;
  try {
    existing = await projectFolder.getDirectoryHandle(dirName);
  } catch (_err) {
    existing = null;
  }
  if (existing) {
    let empty = true;
    for await (const _entry of existing.keys()) {
      empty = false;
      break;
    }
    if (!empty) return { error: `A lecture called "${dirName}" is already in the folder.` };
    return { dir: existing, dirName, created: false };
  }
  try {
    return { dir: await projectFolder.getDirectoryHandle(dirName, { create: true }), dirName, created: true };
  } catch (err) {
    return { error: `Couldn't create "${dirName}" in the folder: ${(err && err.message) || err}.` };
  }
}

/** Removes a lecture folder this code just made — only while it is empty. A
    failed first save takes back what it wrote; anything still there arrived
    from someone else (Dropbox, under the same name) and is not ours to
    delete. */
async function discardLectureDir(dirName) {
  await projectFolder.removeEntry(dirName).catch(() => {});
}

/** A project saved in this browser, copied into the folder as a lecture. */
async function copyProjectToFolder(id) {
  setFolderError("");
  let record;
  try {
    record = await projectStoreRequest("readonly", (store) => store.get(id));
  } catch (err) {
    setFolderError(`Couldn't read that project: ${(err && err.message) || err}`);
    return;
  }
  if (!record) return;
  const target = await newLectureDir(record.name);
  if (target.error) {
    setFolderError(`${target.error} Rename the project first.`);
    return;
  }
  try {
    await writeLecture(target.dir, record, newSaveId(), { fresh: true });
  } catch (err) {
    if (target.created) await discardLectureDir(target.dirName);
    setFolderError(`Couldn't copy "${record.name}" to the folder: ${(err && err.message) || err}`);
    return;
  }
  announceFolder(`Copied "${record.name}" to the shared folder.`);
  await refreshFolderList();
}

/** After a reload: the restored batch rejoins the lecture it came from. Its
    next save checks for anyone else's save first, as any save does. */
async function relinkFolderLecture() {
  const link = pendingFolderRelink;
  pendingFolderRelink = null;
  if (!link || !projectFolder || folderLecture) return;
  let handle;
  try {
    handle = await projectFolder.getDirectoryHandle(link.dir);
  } catch (_err) {
    return; // The lecture is gone from the folder; the batch stays, as a batch.
  }
  // Someone else has it open now: rejoining would overwrite their note and
  // save this copy over a lecture they are working in. The batch stays, and
  // the page says how to pick the lecture up again.
  const note = await readInUse(handle);
  await refreshOpenTabs();
  // The page may have moved on while that was read.
  if (folderLecture || jobs.size === 0) return;
  if (othersNote(note)) {
    setError(
      `${noteHolder(note)} has "${link.dir}" open in the shared folder, so this restored copy isn't connected to it. ` +
        "Open it from Projects once they've finished."
    );
    return;
  }
  // When the folder already had everything this copy holds, there is
  // nothing to save; otherwise the next save sends what it is missing, after
  // the usual check for anyone else's save.
  const unchanged = relinkUnchanged(link);
  folderLecture = openedLecture(link.dir, handle, link.saveId || null, unchanged ? batchSignature() : null);
  markInUse(folderLecture);
  if (!unchanged) markDirty();
}

/** Whether a reconnect's batch is still all in the folder: it was when the
    autosave was written, and nothing has changed since it was restored. */
function relinkUnchanged(link) {
  return link.saved === true && (!link.restoredSignature || link.restoredSignature === batchSignature());
}

async function initSharedFolders() {
  if (!SHARED_FOLDERS) return;
  holdTabLock();
  els.folderSection.hidden = false;
  try {
    projectFolder = (await folderHandleStore("readonly", (store) => store.get("projects"))) || null;
  } catch (_err) {
    projectFolder = null;
  }
  if (projectFolder) folderPermission = await folderAccess(projectFolder, false);
  if (folderPermission === "granted") await relinkFolderLecture();
  renderAll();
}

els.chooseFolderBtn.addEventListener("click", chooseProjectFolder);
els.allowFolderBtn.addEventListener("click", allowProjectFolder);
els.saveToFolderBtn.addEventListener("click", saveBatchToFolder);
els.folderUserName.addEventListener("change", () => {
  try {
    localStorage.setItem(FOLDER_USER_KEY, els.folderUserName.value.trim());
  } catch (_err) {
    // Not stored; the name is only a courtesy to teammates.
  }
  if (folderLecture) markInUse(folderLecture);
});

/** Whether the folder is behind the batch on screen — an edit made in the
    last couple of seconds, still waiting on the save's debounce. */
function folderBehind() {
  return !!folderLecture && !folderLecture.conflict && folderLecture.savedSignature !== batchSignature();
}

// Leaving the tab: send the folder what it is missing now rather than after
// the debounce — the browser's own autosave is flushed here too.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && folderBehind()) saveFolderLecture();
});
window.addEventListener("pagehide", () => {
  if (!folderLecture) return;
  // Best effort, as anything during pagehide is. The "open by" note goes only
  // when the folder has everything: with edits still unsaved, it stays, so a
  // teammate is told before opening a lecture that is behind. A reload
  // rejoins the lecture and writes the note again.
  if (folderBehind()) saveFolderLecture();
  else clearInUse(folderLecture);
});
// Back from the back/forward cache: pagehide removed the note, and the
// lecture is open here again.
window.addEventListener("pageshow", (event) => {
  if (event.persisted && folderLecture) markInUse(folderLecture);
});

// ---------- Init ----------

loadSettings();
updateVerbosityDisplay();
annotateOnboardingCosts();
renderVersionBadge();

if (localStorage.getItem(STORAGE_KEYS.onboarded)) {
  showApp();
} else {
  showOnboarding();
}

renderAll();
// The folder is connected after the restore, so a restored batch can rejoin
// the shared-folder lecture it came from.
restoreAutosave().finally(initSharedFolders);
