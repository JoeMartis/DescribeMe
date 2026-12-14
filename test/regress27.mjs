// One slide as a page of its own: "Download as a page" in the slide's ⋯
// menu makes a complete, self-contained page for that one visual — its
// title as the <h1>, the image built in, the description under it.
import fs from "node:fs";
import path from "node:path";
import { launch, makeImage, openWorkspace, outDir } from "./fixtures.mjs";

const results = [];
const check = (name, ok, note = "") => { results.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${note ? "  — " + note : ""}`); };

const { b, page, problems } = await launch({ acceptDownloads: true });
await openWorkspace(page);
const img = (label) => makeImage(page, { w: 400, h: 225, label });
await page.setInputFiles("#railFileInput", [
  { name: "Cell_S1_00-00-01.png", mimeType: "image/png", buffer: await img("one") },
  { name: "Cell_S1_00-00-02.png", mimeType: "image/png", buffer: await img("two") },
  { name: "Cell_S1_00-00-03.png", mimeType: "image/png", buffer: await img("three") },
]);
await page.waitForFunction(() => jobs.size === 3 && [...jobs.values()].every((j) => j.base64));
await page.evaluate(() => {
  const [a, c] = [...jobs.values()];
  a.state = "done"; a.approved = true;
  a.resultHtml = "<h2>Mitosis</h2><p>A diagram of a dividing cell.</p><h3>Phases</h3><ul><li>Prophase</li></ul>"; a.resultText = "Mitosis";
  c.state = "done";
  c.resultHtml = "<p>No heading here, where <math><mi>x</mi></math> is shown.</p>"; c.resultText = "No heading here";
  renderAll(); selectJob(a.id);
});

async function pageFor(index) {
  await page.evaluate((i) => selectJob([...jobs.keys()][i]), index);
  await page.click("#detailPane .js-more");
  const dl = page.waitForEvent("download", { timeout: 15000 }).catch(() => null);
  await page.click("#detailPane .js-slide-page");
  const d = await dl;
  if (!d) return { name: null, src: "" };
  const file = path.join(outDir(), `page-${index}.html`);
  await d.saveAs(file);
  return { name: d.suggestedFilename(), src: fs.readFileSync(file, "utf8"), file };
}

// S1: the page for an approved slide.
const one = await pageFor(0);
check("S1  a page downloads, named for the slide", one.name === "Cell_S1_00-00-01-description.html", one.name || "");
check("S1  a whole document, in English, titled for the visual", /^<!doctype html>\n<html lang="en">/.test(one.src) && one.src.includes("<title>Mitosis</title>"));
const tags = [...one.src.matchAll(/<(h[1-6])\b/g)].map((m) => m[1]).join(" ");
check("S1  the visual's title is the h1, its subheading below", tags === "h1 h2", tags);
check("S1  the image is built in, with its size, and no /static/ path", (one.src.match(/<img src="data:image\/png;base64,/g) || []).length === 1 && !one.src.includes("/static/") && /width="400" height="225"/.test(one.src));
check("S1  no count, no batch around it, only this slide", !/Visual \d+ of/.test(one.src) && !one.src.includes("No heading here"));
check("S1  the timestamp caption is kept", one.src.includes("Visual in video at"));
check("S1  its own CSP: data: images and inline styles only", one.src.includes(`content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"`));
const menuShut = await page.evaluate(() => els.detailPane.querySelector(".js-more-menu").hidden);
check("S1  the menu closes behind it", menuShut);

// S2: a description with no heading, not approved: the file's name is the
// h1, the MathML stays, and the status says it is not approved.
const two = await pageFor(1);
check("S2  with no heading, the file's name is the h1 and the title", /<h1>Cell_S1_00-00-02<\/h1>/.test(two.src) && two.src.includes("<title>Cell_S1_00-00-02</title>"), two.src.slice(300, 420));
check("S2  MathML stays MathML", /<math\b/.test(two.src));
const said = await page.evaluate(() => document.getElementById("statusMessage").textContent);
check("S2  the status says it is not approved yet", /a page for Cell_S1_00-00-02\.png\. It is not approved yet\./.test(said), said);

// S3: opened from disk, it shows its image and asks for nothing.
{
  const viewer = await page.context().newPage();
  const fetched = [];
  viewer.on("request", (r) => { if (!/^(file|data):/.test(r.url())) fetched.push(r.url()); });
  await viewer.goto(`file://${one.file}`);
  const shown = await viewer.evaluate(() => [...document.images].map((i) => i.complete && i.naturalWidth > 0));
  check("S3  opened from disk, the image shows and nothing is fetched", shown.length === 1 && shown[0] && fetched.length === 0, JSON.stringify({ shown, fetched }));
  await viewer.close();
}

// S4: not offered for a slide with nothing described.
const s4 = await page.evaluate(() => { selectJob([...jobs.keys()][2]); return els.detailPane.querySelector(".js-slide-page").hidden; });
check("S4  not offered for a slide with no description", s4 === true);

check("Z  no console errors", problems.length === 0, problems.join(" | "));
await b.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
