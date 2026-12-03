// Jingles: vorladen, dekodieren, zur Serverzeit sample-genau über Web Audio starten (SPEC Abschnitte 1, 6, 8).
//
// Der Jingle-Weg im Audio-Graphen ist vom Mikrofon getrennt: BufferSource → Gain → Ziel. Er erreicht weder den
// Rekorder (der hängt nur am Mikrofon) noch das Live-Gespräch (das sendet den Mikrofon-Track direkt).
// In der Folge sitzt ohnehin die Originaldatei an der Stelle; die Wiedergabe hier ist nur zum Hören.

const V = new URL(import.meta.url).search;
const { dbToGain } = await import(`./util.js${V}`);

// Live-Lautstärke: Jingles kommen auf ungefähr die Lautheit der Stimmen im Gespräch (Mikrofone ohne automatische
// Verstärkung liegen bei etwa −24 LUFS), wie im Mix 2 LU darunter. Ohne Messwert gilt eine feste Absenkung.
const LIVE_TARGET_LUFS = -26;
const LIVE_FALLBACK_DB = -8;
const LIVE_MAX_BOOST_DB = 6;
/** Wie oft ein Sound nach einem Ladefehler neu versucht wird, und wie lange dazwischen gewartet wird. */
const RETRY_MAX = 3;
const RETRY_WAIT_MS = 20000;

/** Opus (Ogg) zuerst, wenn der Browser es abspielen kann; WAV bleibt der Rückfall (SPEC Abschnitt 8, Jingles). */
export function soundFormats() {
  let opus = false;
  try { opus = !!new Audio().canPlayType('audio/ogg; codecs="opus"'); } catch { /* ohne Audio-Element */ }
  return opus ? ["opus", "wav"] : ["wav"];
}

function withFormat(url, fmt) {
  return fmt === "wav" ? url : url + (url.includes("?") ? "&" : "?") + "format=" + fmt;
}

/** Datei holen und dekodieren; `info` sammelt, was ankam (für das Fehler-Log). */
async function fetchDecode(ctx, url, headers, cache, info) {
  const r = await fetch(url, { headers, cache });
  info.status = r.status;
  info.type = r.headers.get("content-type");
  if (!r.ok) throw new Error("http " + r.status);
  const data = await r.arrayBuffer();
  info.bytes = data.byteLength;
  info.head = String.fromCharCode(...new Uint8Array(data, 0, Math.min(12, data.byteLength))).replace(/[^\x20-\x7e]/g, ".");
  return await ctx.decodeAudioData(data);
}

/** Gerätecheck: kommt eine Audiodatei in diesem Netz an und lässt sie sich dekodieren? -> {ok, format, tries} */
export async function probeNetwork() {
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!OAC) return { ok: true, format: null, tries: [] };
  const tries = [];
  for (const fmt of soundFormats()) {
    const info = { format: fmt };
    try {
      const ctx = new OAC(2, 48000, 48000);
      await fetchDecode(ctx, withFormat("/api/p/sound-probe", fmt), {}, "no-store", info);
      return { ok: true, format: fmt, tries };
    } catch (e) {
      info.reason = `${(e && e.name) || "Error"}: ${(e && e.message) || e}`;
      tries.push(info);
    }
  }
  return { ok: false, format: null, tries };
}

export function liveGainDb(sound, gainDb) {
  const g = gainDb ?? (sound && sound.gain_db) ?? 0;
  const lufs = sound && sound.lufs;
  const norm = typeof lufs === "number" && Number.isFinite(lufs) ? Math.min(LIVE_MAX_BOOST_DB, LIVE_TARGET_LUFS - lufs) : LIVE_FALLBACK_DB;
  return norm + g;
}

export class JinglePlayer extends EventTarget {
  constructor(ctx, audioClock, serverClock, token) {
    super();
    this.ctx = ctx;
    this.audioClock = audioClock;
    this.serverClock = serverClock;
    this.token = token;
    this.buffers = new Map();   // sound_id → Promise<AudioBuffer>
    this.loaded = new Set();
    this.failed = new Set();
    this.failInfo = new Map();  // sound_id → {tries, last, reason}
    this.format = new Map();    // sound_id → "opus" | "wav" (was geklappt hat)
    this.playing = new Map();   // event_id → {src, gain, at, duration_ms, sound_id, stopAt, endsAt}
    this.master = new GainNode(ctx, { gain: 1 });
    this.master.connect(ctx.destination);
  }

  /** Neuer AudioContext (nach einem Neuaufbau). Geladene Puffer bleiben nutzbar; laufende Jingles neu einplanen
   *  übernimmt syncActive beim nächsten Raumstand. */
  setContext(ctx, audioClock) {
    for (const e of this.playing.values()) { try { if (e.src) e.src.stop(); } catch { /* egal */ } e.src = null; e.gain = null; }
    this.playing.clear();
    try { this.master.disconnect(); } catch { /* egal */ }
    this.ctx = ctx;
    this.audioClock = audioClock;
    this.master = new GainNode(ctx, { gain: this.master.gain.value });
    this.master.connect(ctx.destination);
  }

  /** Alle Sounds des Raums vorladen. Bereits geladene bleiben im Speicher. */
  preload(sounds) {
    for (const s of sounds || []) this.load(s).catch(() => {});
  }

  load(s, { force = false } = {}) {
    if (this.buffers.has(s.id)) return this.buffers.get(s.id);
    // Nach einem Fehler nicht bei jeder Raumänderung neu laden (das waren hunderte Abrufe je Aufnahme), sondern
    // höchstens RETRY_MAX-mal mit Abstand; ein Klick auf den Sound (force) versucht es sofort noch einmal.
    const fi = this.failInfo.get(s.id);
    if (fi && !force && (fi.tries >= RETRY_MAX || performance.now() - fi.last < RETRY_WAIT_MS)) return Promise.reject(new Error(fi.reason));
    const tries = [];
    const p = (async () => {
      let buf = null, lastErr = null;
      for (const fmt of soundFormats()) {
        const info = { format: fmt };
        try {
          buf = await fetchDecode(this.ctx, withFormat(s.url, fmt), { Authorization: `Bearer ${this.token()}` }, fi ? "reload" : "default", info);
          this.format.set(s.id, fmt);
          break;
        } catch (e) {
          lastErr = e;
          info.reason = `${(e && e.name) || "Error"}: ${(e && e.message) || e}`;
          tries.push(info);
        }
      }
      if (!buf) throw lastErr || new Error("kein Format");
      if (tries.length) this.emit("problem", { sound_id: s.id, label: s.label, recovered: true, tries });
      this.loaded.add(s.id);
      this.failed.delete(s.id);
      this.failInfo.delete(s.id);
      this.emit("loaded", { id: s.id });
      return buf;
    })();
    p.catch((e) => {
      const reason = `${(e && e.name) || "Error"}: ${(e && e.message) || e}`;
      const n = ((fi && fi.tries) || 0) + 1;
      this.failInfo.set(s.id, { tries: n, last: performance.now(), reason });
      this.failed.add(s.id);
      this.buffers.delete(s.id);
      this.emit("loaded", { id: s.id, failed: true });
      this.emit("problem", { sound_id: s.id, label: s.label, attempt: n, reason, tries, ctx_state: this.ctx.state, ctx_rate: this.ctx.sampleRate });
    });
    this.buffers.set(s.id, p);
    return p;
  }

  /** Context-Zeit, zu der Serverzeit `serverMs` aus dem Lautsprecher kommen soll. */
  ctxTimeFor(serverMs) {
    return this.audioClock.ctxTimeForOutput(this.serverClock.serverToPerf(serverMs));
  }

  /** sound.play {event_id, sound_id, at, gain_db, duration_ms} oder Eintrag aus active_sounds. */
  async play(ev, sound) {
    if (this.playing.has(ev.event_id)) return;
    const duration = ev.duration_ms ?? (sound && sound.duration_ms) ?? 0;
    const entry = { sound_id: ev.sound_id, at: ev.at, duration_ms: duration, src: null, gain: null, stopAt: null, endsAt: ev.at + duration, silent: false };
    this.playing.set(ev.event_id, entry);
    this.emit("change");
    let buf;
    try {
      buf = await (this.buffers.get(ev.sound_id) || (sound ? this.load(sound, { force: true }) : Promise.reject(new Error("unbekannt"))));
    } catch {
      // Hier nicht hörbar, bei den anderen schon: Eintrag mit Restzeit stehen lassen, damit man weiß, wann er endet
      if (this.playing.get(ev.event_id) !== entry) return;
      entry.silent = true;
      this.emit("change");
      this.expireSilent(ev.event_id, entry);
      return;
    }
    if (!this.playing.has(ev.event_id) || entry.cancelled) return;
    const ctx = this.ctx;
    const when = this.ctxTimeFor(ev.at);
    const now = ctx.currentTime;
    let offset = 0;
    let start = when;
    if (when < now + 0.005) { offset = now + 0.02 - when; start = now + 0.02; } // später Beitritt: an der richtigen Stelle einsteigen
    if (offset >= buf.duration) { this.playing.delete(ev.event_id); this.emit("change"); return; }
    const gain = new GainNode(ctx, { gain: dbToGain(liveGainDb(sound, ev.gain_db)) });
    const src = new AudioBufferSourceNode(ctx, { buffer: buf });
    src.connect(gain).connect(this.master);
    src.start(start, offset);
    src.onended = () => {
      if (this.playing.get(ev.event_id) === entry) { this.playing.delete(ev.event_id); this.emit("change"); }
    };
    entry.src = src; entry.gain = gain;
    if (entry.pendingStop) this.stop(entry.pendingStop);
  }

  /** sound.stop {event_id, at, fade_ms}: zur Serverzeit ausblenden. */
  stop(ev) {
    const e = this.playing.get(ev.event_id);
    if (!e) return;
    e.stopAt = ev.at;
    e.endsAt = Math.min(e.endsAt, ev.at + (ev.fade_ms || 0));
    if (e.silent) { this.expireSilent(ev.event_id, e); this.emit("change"); return; }
    if (!e.src) { e.pendingStop = ev; this.emit("change"); return; }
    const ctx = this.ctx;
    const t = Math.max(ctx.currentTime, this.ctxTimeFor(ev.at));
    const fade = Math.max(0.01, (ev.fade_ms || 0) / 1000);
    const g = e.gain.gain;
    g.cancelScheduledValues(t);
    g.setValueAtTime(g.value, t);
    g.linearRampToValueAtTime(0, t + fade);
    try { e.src.stop(t + fade + 0.02); } catch { /* schon gestoppt */ }
    this.emit("change");
  }

  /** Stummer Eintrag (Sound hier nicht ladbar) verschwindet, wenn der Sound bei den anderen zu Ende ist. */
  expireSilent(eventId, entry) {
    clearTimeout(entry.timer);
    const wait = Math.max(0, entry.endsAt - this.serverClock.now()) + 200;
    entry.timer = setTimeout(() => {
      if (this.playing.get(eventId) === entry) { this.playing.delete(eventId); this.emit("change"); }
    }, wait);
  }

  /** Raumzustand: laufende Sounds übernehmen, die hier noch nicht spielen (später Beitritt, Neuladen). */
  syncActive(active, soundsById) {
    const now = this.serverClock.now();
    for (const a of active || []) {
      if (this.playing.has(a.event_id)) continue;
      if (a.at + a.duration_ms <= now) continue;
      this.play({ event_id: a.event_id, sound_id: a.sound_id, at: a.at, duration_ms: a.duration_ms }, soundsById.get(a.sound_id));
    }
  }

  /** Restzeit in ms je laufendem Ereignis. */
  remaining() {
    const now = this.serverClock.now();
    const out = [];
    for (const [id, e] of this.playing) out.push({ event_id: id, sound_id: e.sound_id, left: Math.max(0, e.endsAt - now), stopping: e.stopAt != null, started: now >= e.at, silent: e.silent });
    return out;
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
}
