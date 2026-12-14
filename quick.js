"use strict";
// The quick page: one image, one description, copied out. No batch, no
// approval, no projects and nothing saved. The prompts, the image
// preparation, the sanitiser and the editor's tools are shared.js, the same
// copy the full app runs, so a description made here is the description the
// full app would have made.

const $ = (id) => document.getElementById(id);
const q = {
  drop: $("quickDrop"),
  thumb: $("quickThumb"),
  imageName: $("quickImageName"),
  chooseLabel: $("quickChooseLabel"),
  file: $("quickFile"),
  settings: $("quickSettings"),
  key: $("quickKey"),
  keyToggle: $("quickKeyToggle"),
  model: $("quickModel"),
  verbosity: $("quickVerbosity"),
  describe: $("quickDescribe"),
  stop: $("quickStop"),
  error: $("quickError"),
  status: $("quickStatus"),
  result: $("quickResult"),
  warning: $("quickWarning"),
  toolbar: $("quickToolbar"),
  preview: $("quickPreview"),
  copyHtml: $("quickCopyHtml"),
  copyText: $("quickCopyText"),
  edit: $("quickEdit"),
  undo: $("quickUndo"),
  more: $("quickMore"),
  shorter: $("quickShorter"),
  stronger: $("quickStronger"),
};

// The one image, as prepared for the API; the description as it stands; the
// versions before it (earlier), for Undo; the request in flight, if any.
let image = null; // { name, base64, mediaType }
let description = null; // { html, text, textOnly, model, truncated, mathWarning }
let earlier = [];
let inFlight = null; // AbortController
let editing = false;
let thumbUrl = null;

const setStatus = (message) => { q.status.textContent = message; };
function setError(message) {
  q.error.textContent = message;
  q.error.hidden = !message;
}

// ---------- Settings ----------

for (const id of MODEL_LADDER) q.model.add(new Option(`Claude ${MODEL_SHORT_NAMES[id]}`, id));
q.model.value = "claude-sonnet-5";
VERBOSITY_LEVELS.forEach((level, i) => q.verbosity.add(new Option(level.label, String(i))));

// What the full app keeps, when it was asked to keep it: the key, the model
// and the length, read from wherever it put them. Nothing is written back.
function loadKept() {
  let mode = "none";
  try {
    mode = localStorage.getItem(STORAGE_KEYS.persistence) || "none";
    if (mode !== "local" && mode !== "session") return;
    const store = mode === "local" ? localStorage : sessionStorage;
    q.key.value = store.getItem(STORAGE_KEYS.key) || "";
    const model = store.getItem(STORAGE_KEYS.model);
    if (model && MODEL_LADDER.includes(model)) q.model.value = model;
    const verbosity = store.getItem(STORAGE_KEYS.verbosity);
    if (verbosity && VERBOSITY_LEVELS[Number(verbosity)]) q.verbosity.value = verbosity;
  } catch (_err) {
    // Storage refused (a private window): the key is typed in instead.
  }
}
loadKept();
// With no key there is nothing to do until one is given: the fields open.
q.settings.open = !q.key.value.trim();

q.keyToggle.addEventListener("click", () => {
  const show = q.key.type === "password";
  q.key.type = show ? "text" : "password";
  q.keyToggle.textContent = show ? "Hide" : "Show";
  q.keyToggle.setAttribute("aria-pressed", String(show));
});

const textOnlyChosen = () => document.querySelector('input[name="quickMode"]:checked').value === "text";
const strongerThan = (model) => MODEL_LADDER[MODEL_LADDER.indexOf(model) + 1] || null;

function updateControls() {
  const busy = !!inFlight;
  q.describe.disabled = busy || !image;
  q.describe.textContent = busy ? "Describing…" : description ? "Describe again" : "Describe";
  // One bold button at a time: Describe until there is a description, then
  // Copy HTML, which is what comes next.
  q.describe.classList.toggle("btn-primary", !description);
  q.describe.classList.toggle("btn-secondary", !!description);
  q.stop.hidden = !busy;
  q.file.disabled = busy;
  for (const b of [q.more, q.shorter, q.stronger, q.edit, q.undo]) b.disabled = busy;
  if (description) {
    // A transcription is as long as what is printed: no Shorter for one.
    q.shorter.hidden = description.textOnly;
    const next = strongerThan(description.model);
    q.stronger.hidden = !next;
    if (next) q.stronger.textContent = `Redo with ${MODEL_SHORT_NAMES[next]}`;
    q.undo.hidden = earlier.length === 0;
  }
}

// ---------- The image ----------

async function takeImage(file) {
  if (!file || inFlight) return;
  setError("");
  if (!ACCEPTED_TYPES.includes(file.type)) {
    setError(`"${file.name || "That"}" is not an image this can read: it takes PNG, JPEG, WebP or GIF.`);
    return;
  }
  if (file.size > MAX_SOURCE_BYTES) {
    setError(`"${file.name}" is ${(file.size / (1024 * 1024)).toFixed(0)} MB, too large to open in the browser (50 MB at most).`);
    return;
  }
  // A description on screen belongs to the image before: said before it goes.
  if (description && !window.confirm("Start on a new image? The description here will be cleared. Copy it first if you need it.")) return;
  setStatus("Reading the image…");
  try {
    const prepared = await prepareImageForUpload(file);
    image = { name: file.name || "Pasted image", base64: prepared.base64, mediaType: prepared.mediaType };
  } catch (err) {
    setStatus("");
    setError(`That image could not be read: ${(err && err.message) || err}`);
    return;
  }
  if (thumbUrl) URL.revokeObjectURL(thumbUrl);
  thumbUrl = URL.createObjectURL(file);
  q.thumb.src = thumbUrl;
  q.thumb.hidden = false;
  q.imageName.textContent = image.name;
  q.chooseLabel.textContent = "Choose another image";
  clearDescription();
  setStatus(`${image.name} is ready. Choose Describe.`);
  updateControls();
  q.describe.focus();
}

function clearDescription() {
  if (editing) stopEditing(false);
  description = null;
  earlier = [];
  q.result.hidden = true;
  q.preview.replaceChildren();
}

q.file.addEventListener("change", () => {
  takeImage(q.file.files[0]);
  q.file.value = ""; // the same file can be chosen again
});
["dragenter", "dragover"].forEach((type) =>
  document.addEventListener(type, (e) => {
    e.preventDefault();
    q.drop.classList.add("dragover");
  })
);
["dragleave", "drop"].forEach((type) =>
  document.addEventListener(type, (e) => {
    e.preventDefault();
    q.drop.classList.remove("dragover");
  })
);
document.addEventListener("drop", (e) => {
  const file = [...(e.dataTransfer?.files || [])].find((f) => f.type.startsWith("image/")) || e.dataTransfer?.files?.[0];
  if (file) takeImage(file);
});
// An image on the clipboard — a screenshot, an image copied from a slide.
// Not while typing in the description or a field: that paste is text.
document.addEventListener("paste", (e) => {
  const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith("image/"));
  if (!file) return;
  e.preventDefault();
  takeImage(file);
});

// ---------- The request ----------

async function describe({ revisionKey = null, model = q.model.value, textOnly = textOnlyChosen() } = {}) {
  if (!image || inFlight) return;
  const apiKey = q.key.value.trim();
  if (!apiKey) {
    q.settings.open = true;
    setError("Add your MIT Parley or Anthropic API key first.");
    q.key.focus();
    return;
  }
  if (editing) stopEditing(true);
  setError("");
  const verbosity = VERBOSITY_LEVELS[Number(q.verbosity.value)] || VERBOSITY_LEVELS[0];
  const revision = (revisionKey && REVISIONS[revisionKey]) || "";
  const controller = new AbortController();
  inFlight = controller;
  updateControls();
  setStatus("Describing the image…");
  const headers = { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": ANTHROPIC_VERSION };
  if (keyIsAnthropic(apiKey)) headers["anthropic-dangerous-direct-browser-access"] = "true";
  const body = JSON.stringify({
    model,
    max_tokens: 16384,
    system: buildSystemPrompt(verbosity, revision, textOnly, false),
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: image.mediaType, data: image.base64 } },
          { type: "text", text: buildUserText({ textOnly, transcriptContext: null }) },
        ],
      },
    ],
  });
  try {
    let payload = null;
    for (let attempt = 1; ; attempt += 1) {
      const response = await fetch(`${apiBaseFor(apiKey)}/v1/messages`, { method: "POST", signal: controller.signal, headers, body });
      const read = await readResponseBody(response);
      const problem = () => (read.json ? apiErrorMessage(read.json, response.status) : nonJsonDiagnostic(response, read.raw));
      // Rate limits and server errors clear on their own; anything else
      // would fail the same way again.
      if ((response.status === 429 || response.status >= 500) && attempt < MAX_ATTEMPTS) {
        const wait = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
        setStatus(`The API is busy (${problem()}). Trying again in ${Math.round(wait / 1000)} s…`);
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, wait);
          controller.signal.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("Stopped", "AbortError")); }, { once: true });
        });
        continue;
      }
      if (!response.ok) throw new Error(problem());
      if (!read.json) throw new Error(nonJsonDiagnostic(response, read.raw));
      payload = read.json;
      break;
    }
    if (payload.stop_reason === "refusal") throw new Error("The model declined to describe this image. Try Text & math only, or another model.");
    const block = (payload.content || []).find((c) => c.type === "text");
    if (!block || !block.text.trim()) throw new Error("The API returned no description.");
    if (description) earlier.push(description);
    const fragment = sanitizeHtmlFragment(block.text);
    const holder = document.createElement("div");
    holder.append(fragment.cloneNode(true));
    description = {
      html: holder.innerHTML,
      text: domFragmentToText(fragment),
      textOnly,
      model,
      truncated: payload.stop_reason === "max_tokens",
      mathWarning: rawMathIsWellFormed(block.text) ? null : "The equation markup in this description came back misnested, so it will render scrambled.",
    };
    showDescription();
    setStatus(`${textOnly ? "Transcribed" : "Described"} with ${MODEL_SHORT_NAMES[model]}. Read it over, then copy it.`);
    q.result.scrollIntoView({ block: "start", behavior: "auto" });
    q.copyHtml.focus({ preventScroll: true });
  } catch (err) {
    if (err.name === "AbortError") {
      setStatus(description ? "Stopped. The description is as it was." : "Stopped.");
    } else {
      setStatus("");
      const why = err instanceof TypeError ? describeFetchError(err, apiBaseFor(apiKey)) : (err && err.message) || String(err);
      setError(`${description ? "Couldn't describe it again" : "Couldn't describe the image"}: ${why.replace(/\.$/, "")}.${description ? " The description is as it was." : ""}`);
    }
  } finally {
    inFlight = null;
    updateControls();
  }
}

function showDescription() {
  q.result.hidden = false;
  q.preview.innerHTML = description.html;
  showWarning();
  updateControls();
}

/** Checked on every change, so an edit that mends the math clears it. */
function showWarning() {
  const html = editing ? q.preview.innerHTML : description.html;
  const problems = mathmlProblems(html);
  let message = "";
  if (description.truncated && !editing) {
    message = "This description was cut off: the model ran out of room before it finished. Try Shorter, or a shorter length.";
  } else if (problems.length > 0 || (description.mathWarning && !editing)) {
    const detail = problems.length > 0 ? ` (${[...new Set(problems)].slice(0, 3).join(", ")})` : "";
    message = `${description.mathWarning || "This description's equation markup is malformed and will render scrambled."}${detail} Try a stronger model, or describe it again.`;
  }
  q.warning.textContent = message;
  q.warning.hidden = !message;
}

q.describe.addEventListener("click", () => describe());
q.stop.addEventListener("click", () => inFlight?.abort());
q.more.addEventListener("click", () => describe({ revisionKey: "more", model: description.model, textOnly: false }));
q.shorter.addEventListener("click", () => describe({ revisionKey: "less", model: description.model, textOnly: description.textOnly }));
q.stronger.addEventListener("click", () => {
  const next = strongerThan(description.model);
  if (next) describe({ model: next, textOnly: description.textOnly });
});
q.undo.addEventListener("click", () => {
  if (editing) stopEditing(false);
  if (earlier.length === 0) return;
  description = earlier.pop();
  showDescription();
  setStatus("Back to the description before.");
});

// ---------- Editing ----------

function startEditing() {
  editing = true;
  q.preview.setAttribute("contenteditable", "true");
  // Formatting as tags: the sanitiser drops inline styles on the way out.
  document.execCommand("styleWithCSS", false, "false");
  q.toolbar.hidden = false;
  q.edit.textContent = "Done editing";
  q.edit.setAttribute("aria-pressed", "true");
  q.preview.focus();
  updatePressed();
}

/** Ends the edit; with keep, what was typed becomes the description,
    sanitised as a reply is, and the one before it can be undone to. */
function stopEditing(keep) {
  editing = false;
  q.preview.removeAttribute("contenteditable");
  q.toolbar.hidden = true;
  q.edit.textContent = "Edit";
  q.edit.setAttribute("aria-pressed", "false");
  if (!description) return;
  if (keep) {
    const fragment = sanitizeHtmlFragment(q.preview.innerHTML);
    const holder = document.createElement("div");
    holder.append(fragment.cloneNode(true));
    if (holder.innerHTML !== description.html) {
      earlier.push(description);
      // The words are the person's now: what the model was cut off in, or
      // misnested, is theirs to have mended.
      description = { ...description, html: holder.innerHTML, text: domFragmentToText(fragment), truncated: false, mathWarning: null };
    }
  }
  showDescription();
}

q.edit.addEventListener("click", () => {
  if (editing) {
    stopEditing(true);
    setStatus("Your changes are in the description.");
    q.edit.focus();
  } else {
    startEditing();
  }
});
q.preview.addEventListener("input", () => { if (editing) showWarning(); });
q.preview.addEventListener("keydown", (e) => {
  if (e.key !== "Tab" || !editing || e.altKey || e.ctrlKey || e.metaKey) return;
  if (selectedListItems(q.preview).length === 0) return;
  if (e.shiftKey ? outdentListItems(q.preview) : indentListItems(q.preview)) e.preventDefault();
});
// mousedown is stopped so a click on a tool leaves the selection where it is.
q.toolbar.addEventListener("mousedown", (e) => e.preventDefault());
q.toolbar.addEventListener("click", (e) => {
  const tool = e.target.closest("[data-cmd], [data-block], [data-list], [data-quote]");
  if (!tool || !editing) return;
  if (tool.dataset.list) {
    const moved = tool.dataset.list === "indent" ? indentListItems(q.preview) : outdentListItems(q.preview);
    if (!moved) {
      setStatus(
        tool.dataset.list === "indent"
          ? "Indent works on a list item after the first in its list: it goes under the item above."
          : "Outdent works on an item in a list inside another list."
      );
    }
  } else if (tool.dataset.quote != null) {
    if (!toggleQuote(q.preview)) setStatus("Quote works on the paragraph the cursor is in, or the paragraphs selected.");
  } else if (tool.dataset.block) {
    document.execCommand("formatBlock", false, `<${tool.dataset.block}>`);
  } else {
    document.execCommand(tool.dataset.cmd, false, null);
  }
  q.preview.focus();
  updatePressed();
});

function updatePressed() {
  if (!editing) return;
  q.toolbar.querySelector('[data-cmd="bold"]').setAttribute("aria-pressed", String(document.queryCommandState("bold")));
  q.toolbar.querySelector('[data-cmd="italic"]').setAttribute("aria-pressed", String(document.queryCommandState("italic")));
  q.toolbar.querySelector("[data-quote]").setAttribute("aria-pressed", String(!!quoteAtSelection(q.preview)));
}
document.addEventListener("selectionchange", updatePressed);

// ---------- Copying ----------

async function copy(kind, button) {
  // What is on screen, an edit in progress included.
  if (editing) stopEditing(true);
  const value = kind === "HTML" ? description.html : description.text;
  try {
    await navigator.clipboard.writeText(value);
    setError("");
    setStatus(`Copied the ${kind} to the clipboard.`);
    const label = button.textContent;
    button.textContent = "Copied!";
    setTimeout(() => { button.textContent = label; }, 1500);
  } catch (err) {
    setError(`Could not copy the ${kind}: ${(err && err.message) || err}`);
  }
}
q.copyHtml.addEventListener("click", () => copy("HTML", q.copyHtml));
q.copyText.addEventListener("click", () => copy("text", q.copyText));

// Nothing is saved, so leaving with a description on the page is losing it.
window.addEventListener("beforeunload", (e) => {
  if (description) e.preventDefault();
});

$("versionBadge").textContent = window.APP_VERSION ? `v${window.APP_VERSION}` : "";
updateControls();
