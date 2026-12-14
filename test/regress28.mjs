// The quick page (quick.html): one image in, one description out — described
// with the full app's own prompts, editable, copied as HTML or text. Nothing
// saved, nothing but the API reached.
import { launch, makeImage, APP_URL } from "./fixtures.mjs";

const results = [];
const check = (name, ok, note = "") => { results.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${note ? "  — " + note : ""}`); };

const API = "https://api.anthropic.com/v1/messages";
const QUICK = APP_URL.replace(/index\.html$/, "quick.html");
const { b, page, problems } = await launch();
await page.context().grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});

const sent = [];
const replies = [];
await page.route(API, async (route) => {
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST, OPTIONS" };
  if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
  const body = JSON.parse(route.request().postData());
  sent.push(body);
  const next = replies.shift() || { text: "<h2>Fallback</h2><p>Okay.</p>" };
  if (next.status) return route.fulfill({ status: next.status, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify({ type: "error", error: { type: "x", message: next.message } }) });
  return route.fulfill({ status: 200, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify({ id: "m", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: next.text }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 10 } }) });
});
const offSite = [];
page.on("request", (r) => { if (!r.url().startsWith(new URL(APP_URL).origin) && !/^(data|blob):/.test(r.url()) && r.url() !== API) offSite.push(r.url()); });

await page.goto(QUICK, { waitUntil: "load" });
const settled = () => page.waitForFunction(() => !inFlight);
const state = () => page.evaluate(() => ({
  describe: { label: q.describe.textContent, disabled: q.describe.disabled },
  result: !q.result.hidden,
  preview: q.preview.innerHTML,
  status: q.status.textContent,
  error: q.error.hidden ? "" : q.error.textContent,
  settingsOpen: q.settings.open,
  shorterHidden: q.shorter.hidden,
  stronger: q.stronger.hidden ? "" : q.stronger.textContent,
  undoHidden: q.undo.hidden,
}));

// Q1: as it opens — nothing to describe yet, the key fields open for want of one.
const q1 = await state();
check("Q1  Describe waits for an image", q1.describe.disabled && q1.describe.label === "Describe" && !q1.result, JSON.stringify(q1.describe));
check("Q1  with no key kept, the key fields are open", q1.settingsOpen);
check("Q1  it is the full app's prompts and tools, one copy", await page.evaluate(() => typeof SYSTEM_PROMPT === "string" && typeof sanitizeHtmlFragment === "function" && typeof toggleQuote === "function" && typeof jobs === "undefined"));

// Q2: an image, then no key: said, not sent.
await page.setInputFiles("#quickFile", [{ name: "cell.png", mimeType: "image/png", buffer: await makeImage(page, { w: 2000, h: 1000, label: "cell" }) }]);
await page.waitForFunction(() => !q.describe.disabled);
const q2 = await state();
check("Q2  the image is shown by name and Describe is ready", /cell\.png is ready/.test(q2.status) && await page.evaluate(() => !q.thumb.hidden && q.imageName.textContent === "cell.png"), q2.status);
await page.click("#quickDescribe");
check("Q2  with no key it says so and sends nothing", /Add your MIT Parley or Anthropic API key/.test((await state()).error) && sent.length === 0);

// Q3: described — the description prompt, the image resized, the reply sanitised.
await page.fill("#quickKey", "sk-ant-test-key");
replies.push({ text: '<h2>A cell</h2><p onclick="x()">A diagram of a cell.</p><script>alert(1)</script><p><math><mi>x</mi></math></p><ul><li>Nucleus</li><li>Membrane</li></ul>' });
await page.click("#quickDescribe");
await settled();
const q3 = await state();
const first = sent[0];
check("Q3  sent with the description prompt and its instruction", first.system.startsWith(await page.evaluate(() => SYSTEM_PROMPT)) && first.messages[0].content[1].text === await page.evaluate(() => USER_INSTRUCTION_TEXT));
check("Q3  at the Concise length, on Sonnet, with one image and no previous-visual rules", /VERBOSITY: Concise/.test(first.system) && first.model === "claude-sonnet-5" && first.messages[0].content.filter((c) => c.type === "image").length === 1 && !/PREVIOUS VISUAL/.test(first.system));
check("Q3  the image went resized for the API", await page.evaluate(async (data) => { const i = new Image(); i.src = `data:image/jpeg;base64,${data}`; await i.decode().catch(() => {}); return i.naturalWidth; }, first.messages[0].content[0].source.data) === 1568);
check("Q3  the reply is shown sanitised, its lone equation displayed", q3.result && !/script|onclick/.test(q3.preview) && /<math display="block">/.test(q3.preview) && /<h2>A cell<\/h2>/.test(q3.preview), q3.preview.slice(0, 160));
check("Q3  and the button now says Describe again; a stronger model is offered", q3.describe.label === "Describe again" && q3.stronger === "Redo with Opus 5" && !q3.shorterHidden && q3.undoHidden, JSON.stringify(q3.describe));

// Q4: copying.
await page.click("#quickCopyHtml");
const html = await page.evaluate(() => navigator.clipboard.readText());
await page.click("#quickCopyText");
const text = await page.evaluate(() => navigator.clipboard.readText());
check("Q4  Copy HTML copies the markup, Copy text the words", html === q3.preview && /^A cell\nA diagram of a cell\.\n+Nucleus\nMembrane$/.test(text), JSON.stringify(text));

// Q5: editing — typed changes are kept, sanitised, with nested lists by Tab.
await page.click("#quickEdit");
check("Q5  Edit opens the editor and its toolbar", await page.evaluate(() => q.preview.isContentEditable && !q.toolbar.hidden && q.edit.textContent === "Done editing"));
await page.evaluate(() => { const t = [...q.preview.querySelectorAll("li")][1].firstChild; q.preview.focus(); window.getSelection().setBaseAndExtent(t, 1, t, 1); });
await page.keyboard.press("Tab");
await page.keyboard.type("!");
await page.click("#quickEdit");
const q5 = await state();
check("Q5  Done editing keeps the change: a nested list, valid", /<li>Nucleus<ul><li>M!embrane<\/li><\/ul><\/li>/.test(q5.preview.replace(/\s+/g, "")) && !q5.undoHidden, q5.preview.slice(-120));
await page.click("#quickCopyHtml");
check("Q5  and Copy HTML copies the edited one", (await page.evaluate(() => navigator.clipboard.readText())).includes("M!embrane"));
await page.click("#quickUndo");
check("Q5  Undo brings back the one before", !(await state()).preview.includes("M!embrane"));

// Q6: Shorter keeps the mode and the model; a failure leaves the description.
replies.push({ text: "<h2>A cell</h2><p>Short.</p>" });
await page.click("#quickShorter");
await settled();
check("Q6  Shorter sends the revision under the same prompt", /REVISION: A previous description of this visual was longer/.test(sent[sent.length - 1].system) && (await state()).preview.includes("Short."));
replies.push({ status: 400, message: "Something was wrong with the request" });
await page.click("#quickMore");
await settled();
const q6 = await state();
check("Q6  a request that fails says why and leaves the description as it was", /Couldn't describe it again: Something was wrong with the request\. The description is as it was\.$/.test(q6.error) && q6.preview.includes("Short."), q6.error);

// Q7: Text & math only — the transcription prompt and instruction; no Shorter.
await page.check('input[name="quickMode"][value="text"]');
replies.push({ text: "<h2>Title</h2><p>Line.</p>" });
await page.click("#quickDescribe");
await settled();
const last = sent[sent.length - 1];
const q7 = await state();
check("Q7  Text & math only is asked as a transcription", last.system === await page.evaluate(() => OCR_SYSTEM_PROMPT) && last.messages[0].content[1].text === await page.evaluate(() => OCR_USER_INSTRUCTION_TEXT));
check("Q7  and a transcription is not offered Shorter", q7.shorterHidden && /Transcribed with Sonnet 5/.test(q7.status), q7.status);

// Q8: a new image asks first, then clears the description.
page.removeAllListeners("dialog");
let asked = "";
page.on("dialog", (d) => { asked = d.message(); d.accept(); });
await page.setInputFiles("#quickFile", [{ name: "next.png", mimeType: "image/png", buffer: await makeImage(page, { w: 300, h: 200, label: "next" }) }]);
await page.waitForFunction(() => q.imageName.textContent === "next.png");
const q8 = await state();
check("Q8  a new image asks before clearing the description", /description here will be cleared/.test(asked) && !q8.result && q8.describe.label === "Describe", asked);

// Q9: a key the full app kept is filled in, and nothing is written back.
await page.evaluate(() => { localStorage.setItem("describeme.keyPersistence", "local"); localStorage.setItem("describeme.apiKey", "sk-ant-kept"); localStorage.setItem("describeme.model", "claude-haiku-4-5"); });
await page.goto(QUICK, { waitUntil: "load" });
const q9 = await page.evaluate(() => ({ key: q.key.value, model: q.model.value, open: q.settings.open }));
check("Q9  a key and model kept by the full app are used, the fields folded", q9.key === "sk-ant-kept" && q9.model === "claude-haiku-4-5" && !q9.open, JSON.stringify(q9));
await page.evaluate(() => { q.settings.open = true; });
await page.fill("#quickKey", "sk-ant-typed");
check("Q9  a key typed here is not kept", await page.evaluate(() => localStorage.getItem("describeme.apiKey")) === "sk-ant-kept");

check("Q10 nothing was requested but this site and the API", offSite.length === 0, offSite.join(", "));
// Q3's reply carries an onclick: the browser reports the handler it refused
// to compile as the reply is parsed for sanitising (the full app's page does
// the same). That report is the CSP doing its job; nothing ran.
check("Z  no console errors or CSP violations", problems.filter((m) => !/400|Bad Request|inline event handler|script-src-attr blocked inline/.test(m)).length === 0, problems.join(" | "));
await b.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
