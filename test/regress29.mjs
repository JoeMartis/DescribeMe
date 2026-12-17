// The video in Capture from video is as large as the window allows: with a
// video loaded the dialog fills the window and the footage takes every pixel
// the controls do not need, a small recording scaled up too.
import { launch, makeVideo, openWorkspace } from "./fixtures.mjs";

const results = [];
const check = (name, ok, note = "") => { results.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${note ? "  — " + note : ""}`); };

const { b, page, problems } = await launch();
await openWorkspace(page);
const measure = () => page.evaluate(() => {
  const v = document.querySelector("#videoBox video").getBoundingClientRect();
  const sheet = document.querySelector("#videoDialog .sheet-body");
  const status = document.getElementById("videoStatus").getBoundingClientRect();
  const box = document.getElementById("videoBox").getBoundingClientRect();
  const overlay = document.querySelector("#videoBox .video-crop-overlay")?.getBoundingClientRect();
  return { w: Math.round(v.width), h: Math.round(v.height), ratio: v.width / v.height, scrolls: sheet.scrollHeight > sheet.clientHeight + 1, statusOn: status.bottom <= innerHeight, inside: v.right <= innerWidth && v.left >= 0, hug: Math.abs(box.width - v.width) < 8 && Math.abs(box.height - v.height) < 8, overlay: overlay ? Math.abs(overlay.width - v.width) < 1.5 && Math.abs(overlay.height - v.height) < 1.5 : null };
});

// V1: before a video is chosen the dialog is its ordinary size.
await page.setViewportSize({ width: 1440, height: 900 });
await page.click("#videoBtn");
const small = await page.evaluate(() => Math.round(document.getElementById("videoDialog").getBoundingClientRect().width));
check("V1  with no video chosen, the dialog is its ordinary size", small <= 880, `${small}px`);

// V2: a 640 by 360 recording, on a large window: scaled up to fill it.
await page.setInputFiles("#videoInput", [{ name: "Lecture_3.webm", mimeType: "video/webm", buffer: await makeVideo(page, { seconds: 2, w: 640, h: 360 }) }]);
await page.waitForFunction(() => !document.getElementById("videoStage").hidden && document.getElementById("videoEl").videoWidth > 0);
await page.waitForTimeout(400);
const big = await measure();
check("V2  on a 1440 by 900 window the video is over 1000px wide", big.w >= 1000 && big.h >= 560, JSON.stringify(big));
check("V2  in its own shape, the border hugging it, nothing scrolling", Math.abs(big.ratio - 16 / 9) < 0.02 && big.hug && !big.scrolls && big.statusOn && big.inside, JSON.stringify(big));
const title = await page.evaluate(() => { const h = document.getElementById("videoTitle"); return { labelled: document.getElementById("videoDialog").getAttribute("aria-labelledby") === "videoTitle" && h.textContent.trim() === "Capture from video", tiny: h.getBoundingClientRect().width <= 2 }; });
check("V2  the title is still the dialog's name, off screen", title.labelled && title.tiny, JSON.stringify(title));

// V3: a short window, as a laptop at 200% zoom: still most of the dialog.
await page.setViewportSize({ width: 1000, height: 576 });
await page.waitForTimeout(300);
const short = await measure();
check("V3  on a 1000 by 576 window the video is about 300px tall, not a thumbnail", short.h >= 280 && !short.scrolls && short.statusOn, JSON.stringify(short));

// V4: a phone: it fits the width, and the sheet scrolls if it must.
await page.setViewportSize({ width: 420, height: 800 });
await page.waitForTimeout(300);
const phone = await measure();
check("V4  on a narrow window it fits the width", phone.inside && phone.w >= 300, JSON.stringify(phone));

// V5: the crop overlay still lies exactly on the video.
await page.setViewportSize({ width: 1440, height: 900 });
await page.waitForTimeout(300);
await page.click("#videoCropBtn");
const crop = await measure();
check("V5  the crop overlay lies exactly on the video", crop.overlay === true, JSON.stringify(crop));

// V6: closing is stepping away. The video, its place, its transcript and
// its crop are all there on coming back; Remove video lets them go.
await page.setInputFiles("#transcriptInput", [{ name: "Lecture_3.srt", mimeType: "text/plain", buffer: Buffer.from("1\n00:00:00,000 --> 00:00:05,000\nHello there.\n") }]);
await page.evaluate(async () => { const v = document.getElementById("videoEl"); v.currentTime = 1; await new Promise((r) => v.addEventListener("seeked", r, { once: true })); });
const before = await page.evaluate(() => ({ hint: document.getElementById("transcriptHint").textContent, crop: cropModeOn() }));
await page.click("#videoClose");
const away = await page.evaluate(() => ({ open: document.getElementById("videoDialog").open, label: document.getElementById("videoBtnLabel").textContent, paused: document.getElementById("videoEl").paused }));
check("V6  closed, the header's button says Back to video", !away.open && away.label === "Back to video" && away.paused, JSON.stringify(away));
await page.click("#videoBtn");
const back = await page.evaluate(() => ({
  stage: !document.getElementById("videoStage").hidden,
  at: Math.round(document.getElementById("videoEl").currentTime),
  name: document.getElementById("videoFileName").textContent,
  hint: document.getElementById("transcriptHint").textContent,
  transcript: !!videoTranscript,
  crop: cropModeOn(),
  status: document.getElementById("videoStatus").textContent,
}));
check("V6  back, the video is where it was, with its transcript and crop", back.stage && back.at === 1 && back.name === "Lecture_3.webm" && back.transcript && back.hint === before.hint && back.crop === before.crop, JSON.stringify(back));
check("V6  and the dialog says so", /Lecture_3\.webm is where you left it, at 0:01\./.test(back.status), back.status);
await page.click("#videoRemove");
const gone = await page.evaluate(() => ({ stage: document.getElementById("videoStage").hidden, name: document.getElementById("videoFileName").textContent, transcript: !!videoTranscript, label: document.getElementById("videoBtnLabel").textContent, remove: document.getElementById("videoRemove").hidden, src: document.getElementById("videoEl").hasAttribute("src") }));
check("V6  Remove video lets it all go", gone.stage && gone.name === "No video chosen yet." && !gone.transcript && gone.label === "From video" && gone.remove && !gone.src, JSON.stringify(gone));

// V7: Pop out moves the player into a window of its own; capturing from
// there lands a slide in the page; closing it puts the video back.
await page.evaluate(() => { delete window.documentPictureInPicture; Object.defineProperty(window, "documentPictureInPicture", { value: undefined, configurable: true }); });
await page.setInputFiles("#videoInput", [{ name: "Lecture_4.webm", mimeType: "video/webm", buffer: await makeVideo(page, { seconds: 3, w: 640, h: 360 }) }]);
await page.waitForFunction(() => !document.getElementById("videoStage").hidden && els.videoEl.videoWidth > 0);
await page.evaluate(async () => { const v = els.videoEl; v.currentTime = 2; await new Promise((r) => v.addEventListener("seeked", r, { once: true })); });
const [pop] = await Promise.all([page.waitForEvent("popup"), page.click("#videoPopBtn")]);
await pop.waitForFunction(() => !!document.querySelector("#videoStage video") && document.styleSheets.length > 0 && [...document.styleSheets].every((s) => { try { return s.cssRules.length > 0; } catch (_e) { return false; } }));
await pop.setViewportSize({ width: 1000, height: 700 });
await pop.waitForTimeout(500);
const out = await page.evaluate(() => ({ dialogOpen: els.videoDialog.open, inPage: !!document.querySelector("#videoStage"), label: els.videoBtnLabel.textContent, at: Math.round(els.videoEl.currentTime), popBtn: els.videoPopBtn.textContent }));
const inPop = await pop.evaluate(() => { const v = document.querySelector("#videoStage video").getBoundingClientRect(); const s = document.querySelector(".sheet-body"); return { w: Math.round(v.width), h: Math.round(v.height), scrolls: s.scrollHeight > s.clientHeight + 1, name: document.getElementById("videoFileName").textContent, title: document.title }; });
check("V7  popped out, the player is in its own window and gone from the page", !out.dialogOpen && !out.inPage && inPop.name === "Lecture_4.webm" && /capture from video/.test(inPop.title), JSON.stringify({ out, inPop }));
check("V7  at the place it was, large, nothing scrolling", out.at === 2 && inPop.w >= 700 && !inPop.scrolls, JSON.stringify({ out, inPop }));
check("V7  the page says how to get it back", out.label === "Bring video back" && out.popBtn === "Put back", JSON.stringify(out));
const slidesBefore = await page.evaluate(() => jobs.size);
await pop.click("#videoCapture");
const captured = await page.waitForFunction((n) => jobs.size === n + 1, slidesBefore, { timeout: 8000 }).then(() => true).catch(() => false);
const newest = await page.evaluate(() => { const j = [...jobs.values()].pop(); return j ? { name: j.name, seconds: j.captureSeconds } : null; });
check("V7  a capture made in that window is a slide in the page", captured && /^Lecture_4_00-00-02/.test(newest?.name || "") && newest.seconds === 2, JSON.stringify(newest));
await pop.keyboard.press("Tab");
await pop.evaluate(() => document.querySelector(".sheet-body").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
check("V7  the arrow keys still step the video there", await page.evaluate(() => els.videoEl.currentTime) < 2);
await pop.close();
await page.waitForFunction(() => !!document.querySelector("#videoDialog #videoStage"));
const home = await page.evaluate(() => ({ label: els.videoBtnLabel.textContent, popBtn: els.videoPopBtn.textContent, loaded: !els.videoStage.hidden && els.videoEl.hasAttribute("src"), paused: els.videoEl.paused, open: els.videoDialog.open }));
check("V7  closing that window puts the video back in the page, still loaded", home.label === "Back to video" && home.popBtn === "Pop out" && home.loaded && home.paused && !home.open, JSON.stringify(home));
await page.click("#videoBtn");
check("V7  and Back to video opens it as before", await page.evaluate(() => els.videoDialog.open && !els.videoStage.hidden));
// Out again, and back with the header's button.
const [pop2] = await Promise.all([page.waitForEvent("popup"), page.click("#videoPopBtn")]);
await page.waitForFunction(() => els.videoBtnLabel.textContent === "Bring video back");
await page.click("#videoBtn");
await page.waitForFunction(() => els.videoDialog.open && !!document.querySelector("#videoDialog #videoStage"));
check("V7  the header's button brings it back and closes the window", pop2.isClosed() || await pop2.evaluate(() => false).catch(() => true));

check("Z  no console errors", problems.length === 0, problems.join(" | "));
await b.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
