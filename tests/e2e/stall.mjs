// Der AudioContext bleibt stehen (Bluetooth-Kopfhörer springen kurz aufs Handy und zurück): Der Wächter merkt, dass
// kein Ton mehr ankommt, baut das Audio neu auf (neue Spur, Jingles im neuen Context) und meldet das. Simuliert wird der
// Ausfall mit suspend() und einem resume(), das nichts tut. Danach: Stopp schließt alle Spuren ab, auch wenn beim
// Stopp kein Ton mehr käme.
//
//   ./dev.sh serve-e2e 8196      (anderes Terminal)
//   node tests/e2e/stall.mjs

import { launch, page, enter, newInvite, clearCurrent, ensureSounds, BASE, sleep, log } from "./lib.mjs";

const failures = [];
const check = (ok, what) => { if (!ok) { failures.push(what); log("FEHLER:", what); } else log("ok:", what); };

async function main() {
  await clearCurrent();
  await ensureSounds();
  const browser = await launch();
  const host = await page(browser, "host", { viewport: { width: 1280, height: 900 } });
  await host.goto(BASE + "/studio");
  await enter(host);
  await host.waitForFunction(() => window.__studio.socket && window.__studio.socket.connected && window.__studio.room, null, { timeout: 15000 });
  const inv = await newInvite("Max", "single");
  const guest = await page(browser, "gast");
  await guest.goto(inv.url.replace(/^https?:\/\/[^/]+/, BASE));
  await enter(guest, { name: "Max" });
  await host.waitForFunction(() => window.__studio.media.size === 1, null, { timeout: 20000 });

  await host.click("#ps-start");
  await host.waitForFunction(() => window.__studio.recorder.track && window.__studio.recorder.track.frames > 0, null, { timeout: 20000 });
  await sleep(2500);
  const before = await host.evaluate(() => ({ track: window.__studio.recorder.track.id, ctx: window.__studio.ctx }));

  // Context stirbt und lässt sich nicht wieder anwerfen
  await host.evaluate(async () => {
    const c = window.__studio.ctx;
    window.__deadCtx = c;
    c.resume = async () => {};
    await c.suspend();
  });
  await host.waitForFunction((t) => {
    const S = window.__studio;
    return S.ctx !== window.__deadCtx && S.ctx.state === "running" && S.recorder.track && S.recorder.track.id !== t && S.recorder.track.frames > 0;
  }, before.track, { timeout: 15000 });
  check(true, "Wächter: neuer AudioContext, neue Spur mit Ton");
  const s = await host.evaluate(() => ({
    jingleCtx: window.__studio.jingles.ctx === window.__studio.ctx,
    banners: [...document.querySelectorAll(".ps-banner p")].map((b) => b.textContent),
  }));
  check(s.jingleCtx, "Jingles spielen im neuen Context");
  await host.waitForFunction(() => [...document.querySelectorAll(".ps-banner p")].some((b) => /laufen wieder/.test(b.textContent)), null, { timeout: 5000 })
    .then(() => check(true, "Banner: Aufnahme und Jingles laufen wieder"), () => check(false, "Banner fehlt"));

  // Jingle im neuen Context
  await host.keyboard.press("1");
  await sleep(1500);
  const playing = await host.evaluate(() => [...window.__studio.jingles.playing.values()].some((e) => e.src));
  check(playing, "Jingle spielt nach dem Neuaufbau");

  await sleep(2000);
  await host.click("#ps-stop");
  await host.click("#ps-stop-confirm");
  await host.waitForFunction(() => !window.__studio.recorder.busy, null, { timeout: 30000 });
  const tr = await host.evaluate(async () => (await (await fetch(`/api/host/episodes/${window.__studio.room.episode.id}`)).json()).tracks.filter((t) => t.participant_id === window.__studio.me.id));
  check(tr.length === 2 && tr.every((t) => t.status === "complete" && t.total_frames > 0), `Host: ${tr.length} Spuren, alle vollständig mit Ton (${tr.map((t) => t.status + "/" + t.total_frames).join(", ")})`);

  const errs = [...host.__errors, ...guest.__errors].filter((e) => !/favicon|ERR_|Failed to load resource/.test(e));
  check(!errs.length, `keine Konsolenfehler${errs.length ? ": " + errs.slice(0, 3).join(" | ") : ""}`);
  await browser.close();
  if (failures.length) { log(`${failures.length} Fehler`); process.exit(1); }
  log("alles in Ordnung");
}

main().catch((e) => { console.error(e); process.exit(1); });
