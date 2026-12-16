// The slide pane, calmer: one big button at a time (Approve while a slide
// needs it, and Export only while none does), the file name once, the
// everyday actions as quiet text buttons under the description, and Remove
// from batch out of the way in a ⋯ menu.
import { launch, makeImage, openWorkspace } from "./fixtures.mjs";

const results = [];
const check = (name, ok, note = "") => { results.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${note ? "  — " + note : ""}`); };

const { b, page, problems } = await launch();
await openWorkspace(page);
await page.context().grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});

const img = (label) => makeImage(page, { w: 400, h: 225, label });
await page.setInputFiles("#railFileInput", [
  { name: "Pane_S1_00-00-01.png", mimeType: "image/png", buffer: await img("pane one") },
  { name: "Pane_S1_00-00-02.png", mimeType: "image/png", buffer: await img("pane two") },
]);
await page.waitForFunction(() => jobs.size === 2 && [...jobs.values()].every((j) => j.base64));
await page.evaluate(() => {
  for (const [i, j] of [...jobs.values()].entries()) {
    j.state = "done";
    j.resultHtml = `<h2>Pane</h2><p>Description ${i + 1}.</p>`;
    j.resultText = `Pane Description ${i + 1}.`;
  }
  renderAll();
  selectJob([...jobs.keys()][0]);
});

const pane = () => page.evaluate(() => {
  const d = els.detailPane;
  const vis = (sel) => { const e = d.querySelector(sel); return !!e && !e.closest("[hidden]") && e.getClientRects().length > 0; };
  return {
    place: d.querySelector(".js-kicker").textContent,
    name: d.querySelector(".js-pane-name").textContent,
    shared: d.querySelector(".js-pane-name .rail-name-shared")?.textContent || "",
    bar: vis(".js-approve-bar"),
    approveInStatus: !!d.querySelector(".js-status-actions .js-approve"),
    approveLabel: d.querySelector(".js-approve-label").textContent,
    removeVisible: vis(".js-remove"),
    actionsAfterDesc: !!d.querySelector(".js-desc ~ .js-desc-actions"),
    exportPrimary: els.exportBtn.classList.contains("btn-primary"),
  };
});

// P1: where the slide is, and its name once.
const p1 = await pane();
check("P1  the pane says where the slide is", p1.place === "Slide 1 of 2", p1.place);
check("P1  and its file name once, the shared part quiet", p1.name === "Pane_S1_00-00-01.png" && p1.shared === "Pane_S1_", JSON.stringify(p1));
check("P1  the everyday actions sit under the description", p1.actionsAfterDesc);

// P2: a slide to review: Approve is the big button, and Export steps back.
check("P2  Approve is at the foot while the slide needs it", p1.bar && !p1.approveInStatus && p1.approveLabel === "Approve & next", JSON.stringify(p1));
check("P2  Export is not red meanwhile", !p1.exportPrimary);

// P3: approved: the button goes up beside the tag as Un-approve.
await page.evaluate(() => { const j = [...jobs.values()][0]; j.approved = true; selectJob(j.id); });
const p3 = await pane();
check("P3  approved, the foot bar goes and Un-approve sits in the status row", !p3.bar && p3.approveInStatus && p3.approveLabel === "Un-approve", JSON.stringify(p3));
check("P3  with nothing waiting on this slide, Export is red", p3.exportPrimary);
await page.click("#detailPane .js-status-actions .js-approve");
check("P3  Un-approve still un-approves", await page.evaluate(() => ![...jobs.values()][0].approved));

// P4: Remove from batch is in the ⋯ menu.
await page.evaluate(() => selectJob([...jobs.keys()][1]));
check("P4  Remove is not on show", !(await pane()).removeVisible);
await page.click("#detailPane .js-more");
const opened = await page.evaluate(() => ({ expanded: els.detailPane.querySelector(".js-more").getAttribute("aria-expanded"), focus: document.activeElement?.classList.contains("js-slide-page"), remove: !!els.detailPane.querySelector(".js-more-menu .js-remove:not([hidden])") }));
check("P4  ⋯ opens the menu, focus on its first item, Remove in it", opened.expanded === "true" && opened.focus && opened.remove, JSON.stringify(opened));
await page.keyboard.press("Escape");
const closed = await page.evaluate(() => ({ hidden: els.detailPane.querySelector(".js-more-menu").hidden, focus: document.activeElement?.classList.contains("js-more") }));
check("P4  Escape closes it and returns to ⋯", closed.hidden && closed.focus, JSON.stringify(closed));
await page.click("#detailPane .js-more");
await page.click("#detailPane .js-remove");
check("P4  Remove from batch removes the slide", await page.evaluate(() => jobs.size === 1));

// P5: Copy keeps its icon after saying Copied!
await page.click("#detailPane .js-copy-text");
await page.waitForTimeout(100);
const copied = await page.evaluate(() => { const btn = els.detailPane.querySelector(".js-copy-text"); return { text: btn.textContent.trim(), svg: !!btn.querySelector("svg") }; });
check("P5  Copy says Copied! and keeps its icon", copied.text === "Copied!" && copied.svg, JSON.stringify(copied));

// P6: a long lecture name is said once, on one line: the part its segment
// shares gives way with an ellipsis, the slide's own part stays whole.
const long = "USM_M1_V6_Semiconductor_Manufacturing_and_the_Knowledge_Age_FINAL";
await page.setInputFiles("#railFileInput", [
  { name: `${long}_00-03-28.png`, mimeType: "image/png", buffer: await img("long one") },
  { name: `${long}_00-04-10.png`, mimeType: "image/png", buffer: await img("long two") },
]);
await page.waitForFunction(() => [...jobs.values()].filter((j) => j.name.startsWith("USM")).length === 2 && [...jobs.values()].every((j) => j.base64));
await page.setViewportSize({ width: 1000, height: 700 });
const p6 = await page.evaluate(() => {
  selectJob([...jobs.values()].find((j) => j.name.startsWith("USM")).id);
  const d = els.detailPane;
  const pane = d.querySelector(".slide-pane").getBoundingClientRect();
  const name = d.querySelector(".js-pane-name");
  const shared = name.querySelector(".rail-name-shared");
  const own = name.querySelector(".rail-name-own");
  return {
    place: d.querySelector(".js-kicker").textContent,
    oneLine: name.getBoundingClientRect().height < 30,
    inside: name.getBoundingClientRect().right <= pane.right + 1,
    cut: shared.scrollWidth > shared.clientWidth,
    ownWhole: own.scrollWidth <= own.clientWidth + 1 && own.getBoundingClientRect().height < 30,
    text: name.textContent,
    title: name.title,
  };
});
await page.setViewportSize({ width: 1280, height: 800 });
check("P6  the place line does not repeat the segment's name", p6.place === "Slide 1 of 2", p6.place);
check("P6  the name is one line, its shared part cut short, its own part whole", p6.oneLine && p6.inside && p6.cut && p6.ownWhole, JSON.stringify(p6));
check("P6  and is still there in full, as text and as the tooltip", p6.text === `${long}_00-03-28.png` && p6.title === p6.text, JSON.stringify(p6));

check("Z  no console errors", problems.length === 0, problems.join(" | "));
await b.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
