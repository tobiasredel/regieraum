// Jingle lässt sich beim Host nicht abspielen (Firmen-Proxy liefert statt der WAV-Datei eine HTML-Seite, so am
// 2026-11-25 geschehen): Der Knopf zeigt „bei dir stumm“, ein Klick spielt den Jingle beim Gast trotzdem, und beim
// Host steht die Restzeit mit dem Hinweis, bis der Jingle beim Gast zu Ende ist. Der Fehler landet im Server-Log.
// Der Gerätecheck warnt schon vorher, im Studio steht ein Banner. Außerdem: Live laufen Jingles auf Sprachlautheit
// geregelt (deutlich leiser als die Datei), und wer Opus kann, lädt die kleinere Opus-Fassung.
//
//   ./dev.sh serve-e2e 8196      (anderes Terminal)
//   node tests/e2e/jingle-mute.mjs

import { launch, page, enter, newInvite, clearCurrent, ensureSounds, api, BASE, sleep, log } from "./lib.mjs";

const failures = [];
const check = (ok, what) => { if (!ok) { failures.push(what); log("FEHLER:", what); } else log("ok:", what); };

async function main() {
  await clearCurrent();
  await ensureSounds();
  const browser = await launch();
  const host = await page(browser, "host");
  // Proxy-Block nachstellen: alle Jingle-Abrufe des Hosts liefern HTML mit Status 200
  let blocked = 0;
  await host.route(/\/api\/p\/(sounds\/[^/]+\/audio|sound-probe)/, (r) => { blocked++; r.fulfill({ status: 200, contentType: "text/html", body: "<html><body>Bitte warten, Datei wird geprüft</body></html>" }); });
  await host.goto(BASE + "/studio");
  await host.waitForSelector("#ps-jingle-note.is-warn", { timeout: 10000 });
  check(/Firmen-Proxy/.test(await host.locator("#ps-jingle-note").textContent()), "Gerätecheck warnt: Jingles kommen nicht an");
  await enter(host);
  const inv = await newInvite("Max", "single");
  const guest = await page(browser, "gast");
  await guest.goto(inv.url.replace(/^https?:\/\/[^/]+/, BASE));
  await guest.waitForFunction(() => /kommen in diesem Netz an/.test((document.querySelector("#ps-jingle-note") || {}).textContent || ""), null, { timeout: 10000 });
  check(true, "Gerätecheck beim Gast: Jingles kommen an");
  await enter(guest, { name: "Max" });

  await host.waitForFunction(() => [...document.querySelectorAll(".ps-sound")].some((b) => /stumm/.test(b.textContent)), null, { timeout: 15000 });
  check(true, "Host-Soundboard zeigt „bei dir stumm“");
  await guest.waitForFunction(() => window.__studio.jingles && window.__studio.jingles.loaded.size >= 3, null, { timeout: 15000 });
  check(true, "Gast hat die Jingles geladen");
  const fmts = await guest.evaluate(() => [...window.__studio.jingles.format.values()]);
  check(fmts.length >= 3 && fmts.every((f) => f === "opus"), `Gast lädt die Opus-Fassung (${fmts.join(", ")})`);
  const lens = await guest.evaluate(async () => {
    const out = [];
    for (const s of window.__studio.room.sounds) { const b = await window.__studio.jingles.buffers.get(s.id); out.push([s.duration_ms, Math.round(b.duration * 1000)]); }
    return out;
  });
  check(lens.every(([want, got]) => Math.abs(want - got) <= 25), `Opus-Länge passt zur WAV-Länge (${JSON.stringify(lens)})`);
  check(await host.evaluate(() => /Firmen-Proxy/.test(document.querySelector(".ps-banners").textContent)), "Studio-Banner beim Host");

  // Live-Lautstärke beim Gast: Gain unter 0 dB, wenn die Datei lauter als das Ziel ist
  const sounds = await guest.evaluate(() => window.__studio.room.sounds.map((s) => ({ label: s.label, lufs: s.lufs })));
  check(sounds.every((s) => typeof s.lufs === "number"), `Raum liefert Lautheit je Sound (${JSON.stringify(sounds)})`);

  // Vor dem Klick: keine Abruf-Flut bei Raumänderungen
  const before = blocked;
  for (let i = 0; i < 5; i++) { await host.evaluate((i) => window.__studio.socket.send({ type: "state", mic: i % 2 === 0 }), i); await sleep(300); }
  check(blocked - before <= 0, `keine erneuten Abrufe bei Raumänderungen (${blocked - before} neue, insgesamt ${blocked})`);

  await host.click("#ps-start");
  await host.waitForFunction(() => /Aufnahme läuft/.test(document.querySelector(".ps-status").textContent), null, { timeout: 20000 });
  const intro = host.locator(".ps-sound", { hasText: "Intro" });
  await intro.click();
  await guest.waitForFunction(() => window.__studio.jingles.remaining().some((r) => !r.silent), null, { timeout: 5000 });
  check(true, "Gast spielt den Jingle");
  const gainDb = await guest.evaluate(() => { const e = [...window.__studio.jingles.playing.values()][0]; return e && e.gain ? 20 * Math.log10(e.gain.gain.value) : null; });
  check(gainDb !== null && gainDb < -1, `Live-Gain beim Gast unter der Dateilautstärke (${gainDb && gainDb.toFixed(1)} dB)`);

  await host.waitForSelector(".ps-run .ps-run-mute", { timeout: 5000 });
  const runText = await host.locator(".ps-run").first().textContent();
  check(/noch/.test(runText) && /stumm/.test(runText), `Host sieht Restzeit trotz Stumm: „${runText.trim()}“`);
  const toast = await host.evaluate(() => document.body.textContent.includes("die anderen hören ihn"));
  check(toast, "Host bekommt beim Klick den Hinweis");
  // Intro dauert 6 s: danach ist der Eintrag weg
  await host.waitForFunction(() => !document.querySelector(".ps-run"), null, { timeout: 12000 });
  check(true, "Eintrag verschwindet, wenn der Jingle beim Gast zu Ende ist");

  await host.click("#ps-stop");
  await host.click("#ps-stop-confirm").catch(() => {});
  await sleep(1000);
  await browser.close();
  if (failures.length) { console.log("\nFEHLER:\n- " + failures.join("\n- ")); process.exit(1); }
  console.log("\nalles ok");
}

main().catch((e) => { console.error(e); process.exit(1); });
