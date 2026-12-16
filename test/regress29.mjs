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

check("Z  no console errors", problems.length === 0, problems.join(" | "));
await b.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
