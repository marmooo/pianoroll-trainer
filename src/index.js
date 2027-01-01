import { MIDIPlayer } from "https://cdn.jsdelivr.net/npm/@marmooo/midi-player@0.1.0/+esm";
import { NOTE_MAX, NOTE_MIN, PitchDetector } from "./pitch-detect.js";
import {
  parseWebMidiLinkMessage,
  WEB_MIDI_LINK_CHANNEL,
  WEB_MIDI_LINK_READY,
} from "./webmidilink.js";
import { Modal } from "https://cdn.jsdelivr.net/npm/bootstrap@5.3.8/+esm";
import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  canEncodeAudio,
  Conversion,
  Input,
  Mp4OutputFormat,
  Output,
} from "mediabunny";
import { MidiLibrary } from "https://marmooo.github.io/free-midi/midi-library.js";
import {
  simd as detectSimd,
  threads as detectThreads,
} from "https://cdn.jsdelivr.net/npm/wasm-feature-detect@1.10.1/dist/esm/index.js";

// ---------------------------------------------------------------------------
// The visualizer (canvases, the worker that draws them, and the display
// settings) is not part of this app: it is piano-visualizer's visualizer-ui.js.
// piano-visualizer is served next to this app (on localhost /piano-visualizer/
// is a symlink), so a change there shows up here at once.
// ---------------------------------------------------------------------------
const VISUALIZER_BASE = "/piano-visualizer/";
const {
  calcKeyLayout,
  Draggable,
  extractNotesFromMidy,
  hitTestKey,
  loadSettingsTemplate,
  mountVisualizer,
  songTimeFromInternalTime,
  visualSongTime,
} = await import(`${VISUALIZER_BASE}visualizer-ui.js`);

// ---------------------------------------------------------------------------
// Select midy WASM build via wasm-feature-detect
// Priority: threaded-simd > threads > simd > plain wasm
// ---------------------------------------------------------------------------
const MIDY_BASE = "https://cdn.jsdelivr.net/gh/marmooo/midy@0.7.8/dist";
const MIDY_BUILDS = {
  "threaded-simd": `${MIDY_BASE}/midy.wasm-threaded-simd.js`,
  "threads": `${MIDY_BASE}/midy.wasm-threads.js`,
  "simd": `${MIDY_BASE}/midy.wasm-simd.js`,
  "wasm": `${MIDY_BASE}/midy.wasm.js`,
};

async function selectMidyBuild() {
  const [hasSimd, hasThreads] = await Promise.all([
    detectSimd(),
    detectThreads(),
  ]);
  let key;
  if (hasThreads && hasSimd) key = "threaded-simd";
  else if (hasThreads) key = "threads";
  else if (hasSimd) key = "simd";
  else key = "wasm";
  console.info(
    `[pianoroll-trainer] midy build: ${key} (simd=${hasSimd}, threads=${hasThreads}, crossOriginIsolated=${!!globalThis
      .crossOriginIsolated})`,
  );
  return { key, url: MIDY_BUILDS[key] };
}

const { url: midyUrl } = await selectMidyBuild();
const { Midy } = await import(midyUrl);

const MIDI_DB_MODERN = "https://midi-db.pages.dev";
const MIDI_DB_CLASSICAL = "https://marmooo.github.io/classical-midi-db";
/**
 * Currently selected MIDI DB base URL (modern or classical).
 * Classical is the default because modern songs are hard to play.
 */
let currentMidiDb = MIDI_DB_CLASSICAL;
const MEDIABUNNY_AAC_ENCODER_URL =
  "https://cdn.jsdelivr.net/npm/@mediabunny/aac-encoder@1.62.0/dist/bundles/mediabunny-aac-encoder.mjs";

const htmlLang = document.documentElement.lang;

// Texts used by JS live in the HTML of each language (#i18n, data-* attributes),
// so translations stay in the HTML.
const i18n = document.getElementById("i18n");
function t(key) {
  return i18n.dataset[key];
}

// Bootstrap sets aria-hidden on the modal as it hides, which the browser
// blocks (with a console warning) while focus is still inside it, e.g. on
// the OK button just clicked. Drop the focus first, for every modal.
for (const modalEl of document.querySelectorAll(".modal")) {
  modalEl.addEventListener("hide.bs.modal", () => {
    if (modalEl.contains(document.activeElement)) {
      document.activeElement.blur();
    }
  });
}

// ---- Game settings (Bootstrap modal) ---------------------------------------
// Opened as soon as the page is loaded: the player picks how to play (on-screen
// keyboard, microphone or MIDI keyboard). It can not be closed without OK
// (no x button, no click outside, no Esc). OK stays disabled until the rest of
// this file has run (see "Input mode").
const gameModal = Modal.getOrCreateInstance(
  document.getElementById("gameModal"),
  { backdrop: "static", keyboard: false },
);
gameModal.show();
document.getElementById("openGameSettings").addEventListener(
  "click",
  () => gameModal.show(),
);

// The instrument-app links are written in the HTML. They keep window.opener
// (rel="opener": target="_blank" alone implies noopener) for WebMidiLink.
// On localhost they open the local copy of the app (the same server root
// serves the sibling apps), not the published one: the published copy may
// not speak WebMidiLink yet, and a separately opened tab only reaches the
// same origin.
function openInWindow(event) {
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) {
    return;
  }
  const card = event.currentTarget.closest(".input-mode-card");
  const method = card?.querySelector('input[name^="openMethod"]:checked')
    ?.value;
  const popup = globalThis.open(
    event.currentTarget.href,
    "_blank",
    method === "tab" ? "" : "popup,width=1000,height=720",
  );
  if (popup === null) return; // blocked: the link opens a new tab
  event.preventDefault();
}
for (const el of document.querySelectorAll('input[name^="openMethod"]')) {
  el.addEventListener("change", () => {
    for (
      const other of document.querySelectorAll('input[name^="openMethod"]')
    ) {
      other.checked = other.value === el.value;
    }
  });
}
for (const link of document.querySelectorAll(".midi-keyboard-links a")) {
  if (location.hostname === "localhost" || location.hostname === "127.0.0.1") {
    link.href = location.origin + new URL(link.href).pathname;
  }
  link.addEventListener("click", openInWindow);
}

// Why an input could not be started. kind is a key of #i18n (micNotFound, ...),
// shown as it is in the alert of the modal.
class InputError extends Error {
  constructor(kind) {
    super(kind);
    this.kind = kind;
  }
}

function changeLang() {
  const langObj = document.getElementById("lang");
  const lang = langObj.options[langObj.selectedIndex].value;
  location.href = `/pianoroll-trainer/${lang}/`;
}
const globalCSS = getGlobalCSS();

// ---------------------------------------------------------------------------
// midi library
// ---------------------------------------------------------------------------

const libraryModal = Modal.getOrCreateInstance(
  document.getElementById("screenLibrary"),
);
Modal.getOrCreateInstance(
  document.getElementById("soundFontLibraryModal"),
);

const midiLibrary = new MidiLibrary({
  midiDB: currentMidiDb,
  table: "libraryTable",
  pagination: "libraryPagination",
  columns: "libraryColumns",
  collections: "libraryCollections",
  instruments: "libraryInstruments",
  lang: htmlLang,
  excludeNonRedistributable: true,
  onSelect: async (row) => {
    const buf = await (await fetch(`${midiLibrary.midiDB}/${row.file}`))
      .arrayBuffer();
    await midiPlayer.handleStop();
    // loadMIDI 後に midy.timeline / midy.tempo が揃うので、
    // handlePlay の前に必ず notes を worker へ送る（元の loadMIDI と同じ）
    await midiPlayer.loadMIDI(new Uint8Array(buf));
    setMIDIInfo(toInfoQuery(row));
    reloadNotes(true);
    libraryModal.hide();
    await midiPlayer.handlePlay();
  },
});
// Show the Difficulty column and sort by it, easiest first. The library builds
// a new table when it is loaded and when the category is switched, so this
// wraps setTable() to apply it every time.
const setLibraryTable = midiLibrary.setTable.bind(midiLibrary);
midiLibrary.setTable = (data) => {
  setLibraryTable(data);
  const table = midiLibrary.table;
  const column = table.getColumn("difficulty");
  if (!column) return;
  // rows without a difficulty come last
  column.compare = (a, b) => {
    const av = typeof a.difficulty === "number" ? a.difficulty : Infinity;
    const bv = typeof b.difficulty === "number" ? b.difficulty : Infinity;
    if (av === bv) return 0;
    return av < bv ? -1 : 1;
  };
  if (column.visible === false) table.toggleColumn("difficulty");
  table.sortBy("difficulty", "ascent");
};
midiLibrary.load();

/** Switch MIDI library between modern and classical collections. */
let switchMidiCategoryBusy = false;
async function switchMidiCategory(category) {
  const nextDb = category === "classical" ? MIDI_DB_CLASSICAL : MIDI_DB_MODERN;
  if (midiLibrary.midiDB === nextDb && midiLibrary.fullData) return;
  if (switchMidiCategoryBusy) return;
  switchMidiCategoryBusy = true;
  try {
    currentMidiDb = nextDb;
    midiLibrary.midiDB = nextDb;
    midiLibrary.collections.clear();
    midiLibrary.fullData = null;
    midiLibrary.destroy();
    await midiLibrary.load();
  } catch (err) {
    console.error("Failed to switch MIDI category:", err);
  } finally {
    switchMidiCategoryBusy = false;
  }
}

function initMidiCategoryRadios() {
  const radios = document.querySelectorAll('input[name="midiLibraryCategory"]');
  for (const radio of radios) {
    radio.addEventListener("change", () => {
      if (!radio.checked) return;
      switchMidiCategory(radio.value).catch((err) =>
        console.error("switchMidiCategory failed:", err)
      );
    });
  }
}
initMidiCategoryRadios();

// ---------------------------------------------------------------------------
// soundfont library
// ---------------------------------------------------------------------------

const SOUNDFONT_BASE = "https://soundfonts.pages.dev/";
const DEFAULT_SOUNDFONT = "GeneralUser_GS_v2.0.3";
/** Split soundfont (.../BBB/PPP.sf3) for the key-click sound and the song. */
let soundFontURL = SOUNDFONT_BASE + DEFAULT_SOUNDFONT;
let soundFontListLoaded = false;

async function loadSoundFontLibrary() {
  const el = document.getElementById("soundFontLibraryList");
  try {
    const list = await (await fetch(`${SOUNDFONT_BASE}list.json`)).json();
    el.innerHTML = "";
    list.forEach((sf, i) => {
      const id = `soundFontLibraryItem-${i}`;
      const checked = sf.name === DEFAULT_SOUNDFONT;
      const wrap = document.createElement("div");
      wrap.className = "form-check";
      wrap.innerHTML =
        `<input class="form-check-input" type="radio" name="soundFontLibrary" id="${id}" value="${sf.name}" ${
          checked ? "checked" : ""
        }>` +
        `<label class="form-check-label" for="${id}">${sf.name}</label>`;
      el.appendChild(wrap);
      if (checked) {
        soundFontURL = SOUNDFONT_BASE + sf.name;
        midiPlayer.soundFontURL = soundFontURL;
      }
    });
    soundFontListLoaded = true;
  } catch (err) {
    console.error("Failed to load SoundFont library:", err);
    el.textContent = t("soundFontLoadFailed");
  }
}

document.getElementById("soundFontLibraryList").addEventListener(
  "change",
  (e) => {
    if (e.target.name !== "soundFontLibrary") return;
    soundFontURL = SOUNDFONT_BASE + e.target.value;
    midiPlayer.soundFontURL = soundFontURL;
    if (keySoundEl.checked) loadKeyInstrument(keyInstrumentEl.selectedIndex);
  },
);

document.getElementById("openSoundFontLibrary").addEventListener(
  "click",
  () => {
    if (!soundFontListLoaded) loadSoundFontLibrary();
  },
);

function toggleDarkMode() {
  const html = document.documentElement;
  const newTheme = html.getAttribute("data-bs-theme") === "dark"
    ? "light"
    : "dark";
  html.setAttribute("data-bs-theme", newTheme);
  localStorage.setItem("darkMode", newTheme);
}

function getGlobalCSS() {
  const sheet = new CSSStyleSheet();
  let css = "";
  for (const s of document.styleSheets) {
    try {
      for (const r of s.cssRules) css += r.cssText;
    } catch { /* skip cross-origin sheets */ }
  }
  sheet.replaceSync(css);
  return sheet;
}

// General MIDI percussion channel (0-based). Drums are not pitched, so they
// are neither shown nor scored.
const DRUM_CHANNEL = 9;

// newSong: a different MIDI was loaded (not just a tempo change)
function reloadNotes(newSong = false) {
  // Note times are song-position seconds and do not depend on tempo, so
  // this is only needed after loadMIDI, not after tempoChange.
  const allNotes = extractNotesFromMidy(midy);
  const notes = [];
  for (let i = 0; i < allNotes.length; i++) {
    if (allNotes[i].channel !== DRUM_CHANNEL) notes.push(allNotes[i]);
  }
  worker.postMessage({ type: "call", method: "setNotes", args: [notes] });
  buildScoreNotes(notes);
  if (newSong) showSongInstruments(notes);
}

function onTempoChanged() {
  endedPosition = null;
  // Reset #lastT so the next tick triggers #seekTo at the correct position.
  worker.postMessage({ type: "stop" });
  // Draw at the unclamped song position. resumeTime is already set
  // synchronously by seekTo, while currentTime() may be stale until
  // startTime is updated in the playNotes loop; convert resumeTime
  // (internal timeline seconds) instead of sending it raw.
  worker.postMessage({ type: "tick", currentTime: pausedVisualTime() });
}

function toHttpURL(text) {
  try {
    const url = new URL(text);
    if (url.protocol === "http:" || url.protocol === "https:") return url.href;
  } catch { /* not a valid URL */ }
  return null;
}

function createExternalLink(href, text) {
  const a = document.createElement("a");
  a.href = href;
  a.textContent = text;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

// Shows "title" and "composer · maintainer [license]" of the MIDI.
// The query string is untrusted, so only http(s) links are accepted.
function setMIDIInfo(query) {
  const info = document.getElementById("midiInfo");
  const title = document.getElementById("title");
  const meta = document.getElementById("meta");
  meta.replaceChildren();
  if (!(query instanceof URLSearchParams)) {
    title.textContent = "";
    info.hidden = true;
    return;
  }
  const titleText = query.get("title") ?? "";
  const composer = query.get("composer") ?? "";
  const maintainer = query.get("maintainer") ?? "";
  const web = query.get("web") ?? "";
  const license = query.get("license") ?? "";

  const credits = [];
  if (composer) {
    const span = document.createElement("span");
    span.textContent = composer;
    credits.push(span);
  }
  if (maintainer) {
    const webURL = web ? toHttpURL(web) : null;
    if (webURL) {
      credits.push(createExternalLink(webURL, maintainer));
    } else {
      const span = document.createElement("span");
      span.textContent = maintainer;
      credits.push(span);
    }
  }
  for (let i = 0; i < credits.length; i++) {
    if (i > 0) meta.appendChild(document.createTextNode(" · "));
    meta.appendChild(credits[i]);
  }

  if (license) {
    const licenseURL = toHttpURL(license);
    let badge;
    if (licenseURL) {
      badge = createExternalLink(licenseURL, "License");
      badge.classList.add("text-decoration-none");
    } else {
      badge = document.createElement("span");
      badge.textContent = license;
    }
    badge.classList.add(
      "badge",
      "bg-body-secondary",
      "text-body",
      "border",
      "fw-normal",
    );
    if (credits.length > 0) badge.classList.add("ms-2");
    meta.appendChild(badge);
  }

  title.textContent = titleText;
  info.hidden = titleText === "" && meta.childNodes.length === 0;
}

// Convert a MIDI library row into the same query that ?url= links carry,
// so that both entry points go through setMIDIInfo().
function toInfoQuery(row) {
  const query = new URLSearchParams();
  const fields = ["title", "composer", "maintainer", "web", "license"];
  for (let i = 0; i < fields.length; i++) {
    const value = row[fields[i]];
    if (value) query.set(fields[i], value);
  }
  return query;
}

/**
 * ?c=<siteId>&i=<index>（classical は &db=c）から曲を読み込む。
 * free-midi からの共有リンク専用（旧 ?url= は廃止）。
 */
async function loadMIDIFromQuery() {
  const query = new URLSearchParams(location.search);
  const collectionId = query.get("c");
  const index = Number.parseInt(query.get("i") ?? "", 10);
  if (!collectionId || !Number.isInteger(index) || index < 0) return;

  try {
    const dbBase = query.get("db") === "c" ? MIDI_DB_CLASSICAL : MIDI_DB_MODERN;
    const lang = ["ja", "en"].includes(htmlLang) ? htmlLang : "en";
    const listUrl = `${dbBase}/json/${
      encodeURIComponent(collectionId)
    }/${lang}.json`;
    const list = await (await fetch(listUrl)).json();
    const row = list[index];
    if (!row?.file) {
      throw new Error(`MIDI not found: ${collectionId}#${index}`);
    }

    const col = midiLibrary.collections?.get(collectionId);
    if (col) {
      if (!row.collection) row.collection = col.name;
      if (!row.composer && col.composer) row.composer = col.composer;
      if (!row.maintainer && col.maintainer) row.maintainer = col.maintainer;
      if (!row.web && col.web) row.web = col.web;
      if (!row.license && col.license) row.license = col.license;
    }

    if (dbBase !== midiLibrary.midiDB) {
      currentMidiDb = dbBase;
      midiLibrary.midiDB = dbBase;
    }

    const midiUrl = `${dbBase}/${row.file}`;
    const response = await fetch(midiUrl);
    if (!response.ok) {
      throw new Error(`${response.status} ${response.statusText}`);
    }
    await loadMIDI(await response.blob());
    setMIDIInfo(toInfoQuery(row));
  } catch (error) {
    console.error("Failed to load MIDI from query:", error);
  }
}

async function loadMIDI(file) {
  if (!file) return;
  setMIDIInfo();
  await midiPlayer.handleStop();
  const arrayBuffer = await file.arrayBuffer();
  const uint8Array = new Uint8Array(arrayBuffer);
  // Load into midy first so midy.timeline and midy.tempo are populated
  await midiPlayer.loadMIDI(uint8Array);
  reloadNotes(true);
}

async function loadSoundFont(file) {
  if (!file) return;
  const arrayBuffer = await file.arrayBuffer();
  await midy.loadSoundFont(new Uint8Array(arrayBuffer));
}

async function loadFile(file) {
  const ext = file.name.split(".").at(-1).toLowerCase();
  if (ext === "mid" || ext === "midi") {
    await loadMIDI(file);
  } else if (ext === "sf2" || ext === "sf3") {
    await loadSoundFont(file);
  }
}

// ---- Visualizer (visualizer-ui.js) -----------------------------------------

const viz = mountVisualizer({
  container: document.getElementById("canvasContainer"),
  settings: document.getElementById("visualizerSettings"),
  // the settings (markup and texts) come from piano-visualizer, in our language
  template: await loadSettingsTemplate(htmlLang),
  isRunning: () => rafId !== null,
  getCurrentTime: () => visualSongTime(midy),
  onEnded: () => stopRaf(),
});
const { worker, dpr, mainCanvas } = viz;

// Make the configuration panel draggable. The "Configuration" summary acts
// as a drag handle (a tap on it opens / closes the panel) in addition to the
// panel's own border.
const controls = document.getElementById("controls");
new Draggable(controls, {
  handle: controls.querySelector(":scope > details > summary"),
});

// ---- Audio ---------------------------------------------------------------

const audioContext = new AudioContext();
if (audioContext.state === "running") await audioContext.suspend();
const midy = new Midy(audioContext);
// The song's sound goes through this gate, which follows the mute button of
// the midi-player widget (see "Game"). midy's own master volume can not hold
// "muted" because GM System On resets it to 1.
const songGate = new GainNode(audioContext, { gain: 0 });
midy.masterVolume.disconnect(audioContext.destination);
midy.masterVolume.connect(songGate);
songGate.connect(audioContext.destination);
// A second midy only for the key-click sound, independent of the song.
const keyMidy = new Midy(audioContext);
keyMidy.cacheMode = "none";
const midiPlayer = new MIDIPlayer(midy);
midiPlayer.defaultLayout();
midiPlayer.applyTheme(globalCSS, {
  "midi-player-btn": "btn bg-light-subtle p-1",
  "midi-player-text": "p-1",
  "midi-player-range": "form-range",
});
document.getElementById("midi-player").appendChild(midiPlayer.root);

// ---- Visualizer playback sync ------------------------------------------

// All times sent to the worker are song-position seconds, the basis of
// the note times and of midy.currentTime() since midy 0.7.6 (which
// already excludes startDelay). Do not subtract startDelay again here:
// that was the pre-0.7.6 wall-clock basis and lags the drawing by
// exactly startDelay. The lead-in (notes falling before the first
// sound) comes from visualSongTime(), which unclamps currentTime().
let rafId = null;
// midy does not advance resumeTime when playback ends, so the end
// position is latched here; without it, a redraw after the end would
// jump back to the lead-in position.
let endedPosition = null;
function pausedVisualTime() {
  if (endedPosition !== null) return endedPosition;
  return songTimeFromInternalTime(
    midy.resumeTime,
    midy.startDelay,
    midy.tempo || 1,
  );
}
function applyStartDelay(delay) {
  const d = midy.cacheMode === "audio" ? 0 : delay;
  midy.startDelay = d;
  if (rafId === null) {
    worker.postMessage({ type: "tick", currentTime: pausedVisualTime() });
  }
}
applyStartDelay(2);

document.getElementById("startDelay").addEventListener("change", (event) => {
  applyStartDelay(parseFloat(event.currentTarget.value));
});

// Drive the visualizer with a rAF loop on the main thread, ticking the
// unclamped song position so notes fall during the startDelay lead-in
// and reach the keyboard exactly when they sound.

function startRaf() {
  if (rafId !== null) return;
  function loop() {
    watchSongPosition();
    worker.postMessage({ type: "tick", currentTime: visualSongTime(midy) });
    rafId = requestAnimationFrame(loop);
  }
  rafId = requestAnimationFrame(loop);
}

function stopRaf() {
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
}

// started: new playback from the beginning — reset visualizer state then start rAF
function startVisualizer() {
  stopRaf();
  endedPosition = null;
  worker.postMessage({ type: "stop" });
  startRaf();
}

// paused / visibilitychange hidden: freeze the rAF loop at the exact pause
// position. Send one final tick at the unclamped song position so the
// canvas stops at the correct position, then kill the rAF loop.
function pauseVisualizer() {
  stopRaf();
  worker.postMessage({ type: "tick", currentTime: pausedVisualTime() });
}

// resumed / visibilitychange visible: restart rAF; next tick resumes from current t
function resumeVisualizer() {
  endedPosition = null;
  startRaf();
}

// stopped: reset visualizer state entirely
function stopVisualizer() {
  stopRaf();
  endedPosition = null;
  worker.postMessage({ type: "stop" });
}

function onSeekedVisualizer() {
  endedPosition = null;
  if (rafId === null) {
    worker.postMessage({ type: "tick", currentTime: pausedVisualTime() });
  }
}

function onEndedVisualizer() {
  endedPosition = midy.totalTime;
  stopRaf();
  worker.postMessage({ type: "tick", currentTime: endedPosition });
}

midy.addEventListener("started", startVisualizer);
midy.addEventListener("resumed", resumeVisualizer);
midy.addEventListener("paused", pauseVisualizer);
midy.addEventListener("stopped", stopVisualizer);
midy.addEventListener("seeked", onSeekedVisualizer);
midy.addEventListener("ended", onEndedVisualizer);
midy.addEventListener("tempoChanged", onTempoChanged);

// A hidden tab does not run requestAnimationFrame: freeze the visualizer.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    pauseVisualizer();
  } else if (audioContext.state === "running") {
    resumeVisualizer();
  }
});

// ---- Game ------------------------------------------------------------------
//
// Notes fall like in piano-visualizer and midy plays/pauses/seeks the
// song as usual, but the song is silent by default (muted via songGate): the
// player plays it, either on the on-screen keyboard (click / touch) or on a
// real instrument that the microphone picks up (pitch detection).
//
// Scoring is deliberately simple. An input of pitch P at song time t scores
// +1 when the song has a not-yet-scored note of pitch P that starts within
// HIT_WINDOW seconds of t. There is no MISS count and no part separation, it
// only checks "is there a note of the same pitch". Drums are ignored.

const HIT_WINDOW = 0.25; // seconds, +/- around a note's start time
const KEY_CHANNEL = 0; // keyMidy channel used for the key-click sound
const KEY_VELOCITY = 100;
const USER_KEY_COLOR = "#ffd54f";
const PIANO_NOTE_MIN = 21; // A0
const PIANO_NOTE_MAX = 108; // C8

const game = {
  state: "idle", // "idle" | "playing" | "paused" | "finished"
  score: 0,
};

// Scoring notes sorted by startTime (the timeline is in time order), and the
// same note objects per pitch.
const scoreNotes = [];
const notesByPitch = [];
for (let i = 0; i < 128; i++) notesByPitch.push([]);

const scoreEl = document.getElementById("score");

// Position in the song, in the same song-position seconds as the note
// times. Negative during the start delay.
function songTime() {
  return visualSongTime(midy);
}

function updateGameUI() {
  scoreEl.textContent = game.score;
}

// Score color: black (white in dark mode) unless the player picks one. The
// color can not follow the background (an image / video / color of their
// own), so the player chooses it.
const scoreColorEl = document.getElementById("scoreColor");
const scoreColorResetEl = document.getElementById("scoreColorReset");
let scoreColorCustom = false;

function autoScoreColor() {
  const dark =
    document.documentElement.getAttribute("data-bs-theme") === "dark";
  return dark ? "#ffffff" : "#000000";
}

function showAutoScoreColor() {
  scoreEl.style.color = "";
  scoreColorEl.value = autoScoreColor();
}

scoreColorEl.addEventListener("input", () => {
  scoreColorCustom = true;
  scoreEl.style.color = scoreColorEl.value;
});
scoreColorResetEl.addEventListener("click", () => {
  scoreColorCustom = false;
  showAutoScoreColor();
});
// the picker shows the automatic color while it is in use
new MutationObserver(() => {
  if (!scoreColorCustom) showAutoScoreColor();
}).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ["data-bs-theme"],
});
showAutoScoreColor();

function resetScoring() {
  for (let i = 0; i < 128; i++) {
    const list = notesByPitch[i];
    for (let j = 0; j < list.length; j++) list[j].used = false;
  }
  game.score = 0;
}

// Seeking must not let the player farm score: any jump of the song
// position resets the score and the scored notes. The "seeked" event
// below covers seeking during playback, but a seek while paused (or
// after the end) may not fire it until playback resumes, so the
// position is also watched directly. Normal pause/resume keeps the
// position, so it does not reset.
let lastSongPosition = null; // last observed songTime()
let lastSongWallTime = 0; // performance.now() at that observation

function watchSongPosition() {
  const t = songTime();
  const now = performance.now() / 1000;
  if (lastSongPosition !== null && game.state === "playing") {
    // While playing, the song position advances at the tempo rate.
    const expected = lastSongPosition +
      (now - lastSongWallTime) * (midy.tempo || 1);
    if (t < lastSongPosition - 0.05 || t > expected + 0.5) {
      resetScoring();
      updateGameUI();
    }
  }
  lastSongPosition = t;
  lastSongWallTime = now;
}

// Called by reloadNotes() with the notes sent to the visualizer (no drums).
function buildScoreNotes(notes) {
  for (let i = 0; i < 128; i++) notesByPitch[i].length = 0;
  scoreNotes.length = 0;
  for (let i = 0; i < notes.length; i++) {
    const note = notes[i];
    // The 88-key piano and the pitch detector cannot reach other notes.
    if (note.noteNumber < PIANO_NOTE_MIN || PIANO_NOTE_MAX < note.noteNumber) {
      continue;
    }
    const scoreNote = {
      noteNumber: note.noteNumber,
      startTime: note.startTime,
      used: false,
    };
    notesByPitch[note.noteNumber].push(scoreNote);
    scoreNotes.push(scoreNote);
  }
  game.score = 0;
  updateGameUI();
}

// Mic: `present` flags (by note number) the pitches heard in this frame, and
// `lag` (seconds, by note number) how much later than a reference the detector
// reports a pitch (longer analysis windows report later). Every unscored note
// whose pitch is present and that started near `time - lag` scores +1.
// Returns {noteNumber, residual}: residual = (time - lag) - startTime, how
// much later than expected the sound was heard (used to tune the latency).
function judgePresent(present, lag, time) {
  const hits = [];
  if (game.state !== "playing") return hits;
  let lagMin = 0;
  let lagMax = 0;
  for (let note = NOTE_MIN; note <= NOTE_MAX; note++) {
    if (lag[note] < lagMin) lagMin = lag[note];
    if (lag[note] > lagMax) lagMax = lag[note];
  }
  const from = time - lagMax - HIT_WINDOW;
  let lo = 0;
  let hi = scoreNotes.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (scoreNotes[mid].startTime < from) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < scoreNotes.length; i++) {
    const note = scoreNotes[i];
    if (time - lagMin + HIT_WINDOW < note.startTime) break;
    if (note.used || !present[note.noteNumber]) continue;
    const residual = time - lag[note.noteNumber] - note.startTime;
    if (Math.abs(residual) > HIT_WINDOW) continue;
    note.used = true;
    game.score++;
    hits.push({ noteNumber: note.noteNumber, residual });
  }
  if (hits.length > 0) scoreEl.textContent = game.score;
  return hits;
}

// +1 when an unscored note of the same pitch starts near `time`.
function judgeInput(noteNumber, time) {
  if (game.state !== "playing") return false;
  const list = notesByPitch[noteNumber];
  if (!list || list.length === 0) return false;
  // binary search: first note that starts at or after (time - HIT_WINDOW)
  const from = time - HIT_WINDOW;
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid].startTime < from) lo = mid + 1;
    else hi = mid;
  }
  let best = null;
  let bestDiff = Infinity;
  for (let i = lo; i < list.length; i++) {
    const note = list[i];
    if (time + HIT_WINDOW < note.startTime) break;
    if (note.used) continue;
    const diff = Math.abs(note.startTime - time);
    if (diff < bestDiff) {
      best = note;
      bestDiff = diff;
    }
  }
  if (!best) return false;
  best.used = true;
  game.score++;
  scoreEl.textContent = game.score;
  return true;
}

// ---- Game state follows midy playback ---------------------------------------

midy.addEventListener("started", () => {
  resetScoring();
  game.state = "playing";
  updateGameUI();
});
midy.addEventListener("resumed", () => {
  // Replaying after the end, or resuming at a different position than
  // where it paused (seeked while paused), starts the score over.
  // A plain pause/resume at the same position keeps it.
  if (
    game.state === "finished" ||
    (lastSongPosition !== null &&
      Math.abs(pausedVisualTime() - lastSongPosition) > 0.1)
  ) {
    resetScoring();
  }
  game.state = "playing";
  lastSongPosition = pausedVisualTime();
  lastSongWallTime = performance.now() / 1000;
  updateGameUI();
});
midy.addEventListener("paused", () => {
  game.state = "paused";
  lastSongPosition = pausedVisualTime();
  lastSongWallTime = performance.now() / 1000;
  updateGameUI();
});
midy.addEventListener("seeked", () => {
  // Seeking resets the score; notes may be scored again from zero.
  resetScoring();
  lastSongPosition = songTime();
  lastSongWallTime = performance.now() / 1000;
  updateGameUI();
});
midy.addEventListener("stopped", () => {
  if (game.state !== "finished") game.state = "idle";
  updateGameUI();
});
midy.addEventListener("ended", () => {
  game.state = "finished";
  lastSongPosition = songTime();
  lastSongWallTime = performance.now() / 1000;
  updateGameUI();
});

// The song's audio follows the on/off (mute) button of the midi-player
// widget through songGate. It starts muted because the game does not need the
// song's sound, but the song is still loaded and played normally, so the
// button can be switched at any time, also during playback.
const muteOnButton = midiPlayer.shadow.querySelector(".midi-player-muteOn");
function isSongMuted() {
  // the widget hides the wrapper of the button that is not in effect
  return muteOnButton.parentElement.style.display === "none";
}
function applySongSound() {
  songGate.gain.value = isSongMuted() ? 0 : 1;
}
// the widget's own handler runs first, then the event reaches the shadow root
midiPlayer.shadow.addEventListener("click", applySongSound);
muteOnButton.click(); // muted by default
applySongSound();

// The clock keeps running while the tab is hidden but rAF does not.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) releaseAllKeys();
});

// ---- Visualizer user keys --------------------------------------------------

function setUserKey(noteNumber, color) {
  worker.postMessage({
    type: "call",
    method: "setUserKey",
    args: [noteNumber, color],
  });
}

// ---- Key sound ------------------------------------------------------------
//
// Clicking a key can play a sound so that the sound can be picked up by the
// microphone to check that it scores. It uses its own midy instance (keyMidy)
// so it is independent of the song, and loads only the selected instrument
// (one split-soundfont preset).

const keySoundEl = document.getElementById("keySound");
const keyInstrumentStatusEl = document.getElementById("keyInstrumentStatus");

const keyInstrumentEl = document.getElementById("midi-instrument").content
  .firstElementChild.cloneNode(true);
keyInstrumentEl.id = "keyInstrument";
keyInstrumentEl.classList.add("w-100");
document.getElementById("keyInstrumentContainer").appendChild(keyInstrumentEl);

const loadedInstruments = new Set();
let keyInstrumentRequest = 0;

// program: 0-127 (the <option>s are in program order)
async function loadKeyInstrument(program) {
  const request = ++keyInstrumentRequest;
  const id = `${soundFontURL}#${program}`;
  keyInstrumentStatusEl.textContent = t("instrumentLoading");
  try {
    if (!loadedInstruments.has(id)) {
      const file = String(program).padStart(3, "0");
      await keyMidy.loadSoundFont([`${soundFontURL}/000/${file}.sf3`]);
      loadedInstruments.add(id);
    }
    if (request !== keyInstrumentRequest) return; // a newer selection wins
    keyMidy.setProgramChange(KEY_CHANNEL, program);
    keyInstrumentStatusEl.textContent = t("instrumentReady");
  } catch (err) {
    console.error("Failed to load instrument:", err);
    if (request === keyInstrumentRequest) {
      keyInstrumentStatusEl.textContent = t("instrumentFailed");
    }
  }
}

const songInstrumentsEl = document.getElementById("songInstruments");

// Radio buttons for the programs used by the song, sorted by number. They
// select the key-click instrument just like the <select> does.
function showSongInstruments(notes) {
  const used = new Uint8Array(128);
  for (let i = 0; i < notes.length; i++) used[notes[i].programNumber] = 1;
  songInstrumentsEl.replaceChildren();
  let first = -1;
  for (let program = 0; program < 128; program++) {
    if (!used[program]) continue;
    if (first < 0) first = program;
    const label = document.createElement("label");
    label.className = "form-check form-check-inline me-2";
    const radio = document.createElement("input");
    radio.className = "form-check-input";
    radio.type = "radio";
    radio.name = "songInstrument";
    radio.value = program;
    label.appendChild(radio);
    label.appendChild(
      document.createTextNode(String(program).padStart(3, "0")),
    );
    songInstrumentsEl.appendChild(label);
  }
  // the smallest program is the default
  if (first >= 0) selectKeyInstrument(first);
}

function syncSongInstrumentRadios(program) {
  for (const radio of songInstrumentsEl.querySelectorAll("input")) {
    radio.checked = Number(radio.value) === program;
  }
}

function selectKeyInstrument(program) {
  keyInstrumentEl.selectedIndex = program;
  syncSongInstrumentRadios(program);
  loadKeyInstrument(program);
}

songInstrumentsEl.addEventListener("change", (event) => {
  selectKeyInstrument(Number(event.target.value));
});
keyInstrumentEl.addEventListener("change", () => {
  syncSongInstrumentRadios(keyInstrumentEl.selectedIndex);
  loadKeyInstrument(keyInstrumentEl.selectedIndex);
});
keySoundEl.addEventListener("change", () => {
  if (keySoundEl.checked) loadKeyInstrument(keyInstrumentEl.selectedIndex);
});
if (keySoundEl.checked) loadKeyInstrument(keyInstrumentEl.selectedIndex);

// The returned promise resolves to the midy note, so that a quick release
// can wait for it before sending noteOff.
function startKeySound(noteNumber, velocity = KEY_VELOCITY) {
  return (async () => {
    // while paused the AudioContext is suspended by midy, leave it alone
    if (game.state === "paused") return;
    if (audioContext.state !== "running") await audioContext.resume();
    return await keyMidy.noteOn(KEY_CHANNEL, noteNumber, velocity);
  })();
}

async function stopKeySound(noteNumber, sound) {
  try {
    // no note (paused / no voice loaded): nothing to release
    if (!(await sound)) return;
    await keyMidy.noteOff(KEY_CHANNEL, noteNumber, 0);
  } catch (err) {
    console.error("Key sound error:", err);
  }
}

// ---- Keyboard input (click / touch) ----------------------------------------

const keyInput = document.getElementById("keyInput");

// pointerId -> { noteNumber, sound }
const pointerKeys = new Map();

// The note number of the key under the pointer, or -1. Uses the same layout
// math as the worker that draws the keyboard.
function keyAtPoint(event) {
  // the layout as set in the display settings
  const options = viz.getKeyboardView();
  if (options.showPiano !== "piano") return -1;
  const rect = keyInput.getBoundingClientRect();
  const x = (event.clientX - rect.left) * dpr;
  const y = (event.clientY - rect.top) * dpr;
  const layout = calcKeyLayout(
    mainCanvas.clientWidth * dpr,
    mainCanvas.clientHeight * dpr,
    options,
  );
  return hitTestKey(layout, options, x, y);
}

function pressKey(pointerId, noteNumber, velocity = KEY_VELOCITY) {
  const entry = { noteNumber, sound: null };
  pointerKeys.set(pointerId, entry);
  setUserKey(noteNumber, USER_KEY_COLOR);
  // The key sound is for the on-screen keyboard only.
  if (activeMode === "keys" && keySoundEl.checked) {
    entry.sound = startKeySound(noteNumber, velocity);
  }
  judgeInput(noteNumber, songTime());
}

function releaseKey(pointerId) {
  const entry = pointerKeys.get(pointerId);
  if (!entry) return;
  pointerKeys.delete(pointerId);
  setUserKey(entry.noteNumber, null);
  if (entry.sound) stopKeySound(entry.noteNumber, entry.sound);
}

function releaseAllKeys() {
  for (const pointerId of [...pointerKeys.keys()]) releaseKey(pointerId);
}

// Holding a key must not select text or open the callout / context menu
// (iOS starts a selection on a long press).
for (const type of ["selectstart", "contextmenu", "dragstart"]) {
  keyInput.addEventListener(type, (event) => event.preventDefault());
}

keyInput.addEventListener("pointerdown", (event) => {
  if (event.pointerType === "mouse" && event.button !== 0) return;
  if (activeMode !== "keys") return; // the other inputs are used instead
  const noteNumber = keyAtPoint(event);
  if (noteNumber < 0) return;
  event.preventDefault();
  globalThis.getSelection()?.removeAllRanges();
  keyInput.setPointerCapture(event.pointerId);
  pressKey(event.pointerId, noteNumber);
});

// sliding over other keys plays them one after another (glissando)
keyInput.addEventListener("pointermove", (event) => {
  const entry = pointerKeys.get(event.pointerId);
  if (!entry) return;
  const noteNumber = keyAtPoint(event);
  if (noteNumber === entry.noteNumber) return;
  releaseKey(event.pointerId);
  if (0 <= noteNumber) pressKey(event.pointerId, noteNumber);
});

for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
  keyInput.addEventListener(type, (event) => releaseKey(event.pointerId));
}

// ---- MIDI input (MIDI keyboard / WebMidiLink / Web MIDI) ------------------
//
// Three of the input modes play the same keys as the on-screen keyboard:
// they light the key and score (no key sound: the other side makes it).
// The ids of their notes in pointerKeys are MIDI_KEY_BASE + note (pointer
// ids are small numbers).
//   "midi":    a physical MIDI keyboard, through the Web MIDI API.
//   "webmidi": an instrument app, through a virtual MIDI port (Web MIDI API).
//   "link":    an instrument app over WebMidiLink
//              (https://www.g200kg.com/en/docs/webmidilink/spec.html):
//              "midi,90,3c,7f" strings, so no virtual port is needed and
//              Safari works too. They arrive by postMessage from a related
//              window (one opened the other, or an iframe: a popup or a tab
//              alike) and by BroadcastChannel from a separately opened tab
//              of the same origin. "link,ready" (Level 1) is sent once
//              when the mode starts; presence after that is MIDI Active
//              Sensing ("midi,fe") sent both ways every 150ms (half the
//              300ms Active Sensing period, for latency), so a tab opened
//              later, or closed, is noticed.

const MIDI_KEY_BASE = 1000000;
const MIDI_DRUM_CHANNEL = 9; // channel 10: drum pads are not pitched, ignored
const midiStatusEl = document.getElementById("midiStatus");
const webMidiStatusEl = document.getElementById("webMidiStatus");
const linkStatusEl = document.getElementById("linkStatus");
const linkBadgeEl = document.getElementById("linkBadge");
let midiAccess = null;
let midiLinkSource = null; // the window that announced itself / sent MIDI
let midiLinkSourceAt = 0; // when its last announcement / MIDI arrived
let midiLinkBroadcastAt = 0; // when a BroadcastChannel announcement arrived

// Connected means Active Sensing arrived recently. It is sent every 150ms,
// but a hidden tab's timers are throttled to about 1 second, so the timeout
// is 2 seconds: a closed tab, or output switched off, shows as waiting
// within that. A window merely existing is not enough.
function midiLinkConnected() {
  const now = Date.now();
  return (midiLinkSource !== null && !midiLinkSource.closed &&
    now - midiLinkSourceAt < 2000) ||
    now - midiLinkBroadcastAt < 2000;
}

function updateMidiLinkStatus() {
  const connected = midiLinkConnected();
  const text = t(connected ? "midiLinkConnected" : "midiLinkWaiting");
  linkStatusEl.textContent = text;
  linkStatusEl.className = `badge ${
    connected ? "text-bg-success" : "text-bg-secondary"
  }`;
  // The same state on the main screen, so it stays visible during play.
  linkBadgeEl.hidden = activeMode !== "link";
  linkBadgeEl.textContent = `WebMidiLink: ${text}`;
  linkBadgeEl.className = `badge ${
    connected ? "text-bg-success" : "text-bg-secondary"
  }`;
}

function announceMidiLink(message) {
  // Tell the instrument (the window that announced itself, or the app that
  // opened this one). Broadcast to a separately opened tab of this origin
  // only while no instrument window is sensing: otherwise a separately
  // opened instrument would show "connected" from this sensing while this
  // app takes its notes from the related window, never from that tab.
  const host = globalThis.opener && !globalThis.opener.closed
    ? globalThis.opener
    : globalThis.parent !== globalThis
    ? globalThis.parent
    : null;
  for (const win of new Set([midiLinkSource, host])) {
    if (win && !win.closed) win.postMessage(message, "*");
  }
  const sensing = midiLinkSource !== null && !midiLinkSource.closed &&
    Date.now() - midiLinkSourceAt < 2000;
  if (!sensing) midiLinkChannel?.postMessage(message);
}

// Always listening, so an instrument opened before OK is already known; the
// notes themselves count only while the "link" mode runs. A null source is
// a BroadcastChannel message, which carries no sender window.
function onMidiLinkMessage(data, source) {
  if (data === WEB_MIDI_LINK_READY || data === "midi,fe") {
    if (source) {
      midiLinkSource = source;
      midiLinkSourceAt = Date.now();
    } else midiLinkBroadcastAt = Date.now();
    updateMidiLinkStatus();
    return;
  }
  const bytes = parseWebMidiLinkMessage(data);
  if (bytes === null || activeMode !== "link") return;
  // Once an instrument window has announced itself, take its postMessage
  // notes only from it. BroadcastChannel notes have no sender to check, so
  // while that window is sensing, broadcast notes (another instrument tab)
  // are not taken either: one instrument at a time, not a mix.
  if (
    source && midiLinkSource !== null && !midiLinkSource.closed &&
    source !== midiLinkSource
  ) return;
  if (
    !source && midiLinkSource !== null && !midiLinkSource.closed &&
    Date.now() - midiLinkSourceAt < 2000
  ) return;
  if (source) {
    midiLinkSource = source;
    midiLinkSourceAt = Date.now();
  } else midiLinkBroadcastAt = Date.now();
  updateMidiLinkStatus();
  onMidiMessage({ data: bytes });
}
globalThis.addEventListener("message", (event) => {
  onMidiLinkMessage(event.data, event.source);
});
const midiLinkChannel = "BroadcastChannel" in globalThis
  ? new BroadcastChannel(WEB_MIDI_LINK_CHANNEL)
  : null;
if (midiLinkChannel) {
  midiLinkChannel.onmessage = (event) => onMidiLinkMessage(event.data, null);
}

// The instrument can close without sending note offs: release its keys and
// go back to waiting instead of staying "connected" with a key lit.
let midiLinkWasConnected = false;
setInterval(() => {
  if (midiLinkSource !== null && midiLinkSource.closed) {
    midiLinkSource = null;
  }
  const connected = midiLinkConnected();
  if (midiLinkWasConnected && !connected && activeMode === "link") {
    releaseAllMidiKeys(); // the instrument went away mid-note
  }
  midiLinkWasConnected = connected;
  updateMidiLinkStatus();
}, 250);
// Active Sensing both ways: the instrument sends "midi,fe" while its output
// is on, this receiver sends it while listening. 150ms is half the 300ms
// Active Sensing period, leaving room for latency.
setInterval(() => {
  if (activeMode === "link") announceMidiLink("midi,fe");
}, 150);

function onMidiMessage(event) {
  const data = event.data;
  if (data === null || data.length < 3) return;
  const command = data[0] & 0xf0;
  const channel = data[0] & 0x0f;
  if (channel === MIDI_DRUM_CHANNEL) return;
  const note = data[1];
  const velocity = data[2];
  if (command === 0xb0 && (note === 120 || note === 123)) {
    releaseAllMidiKeys(); // all sound off / all notes off
    return;
  }
  if (note < NOTE_MIN || NOTE_MAX < note) return;
  const id = MIDI_KEY_BASE + note;
  if (command === 0x90 && velocity > 0) {
    if (pointerKeys.has(id)) releaseKey(id);
    pressKey(id, note, velocity);
  } else if (command === 0x80 || command === 0x90) {
    releaseKey(id);
  }
}

function releaseAllMidiKeys() {
  for (const id of [...pointerKeys.keys()]) {
    if (id >= MIDI_KEY_BASE) releaseKey(id);
  }
}

// (Re)attach to the connected inputs; also called when one is plugged in.
function attachMidiInputs(statusEl) {
  const names = [];
  for (const input of midiAccess.inputs.values()) {
    input.onmidimessage = onMidiMessage;
    names.push(input.name);
  }
  statusEl.textContent = names.length > 0
    ? t("midiConnected").replace("{names}", names.join(", "))
    : "";
  return names.length;
}

// mode: "midi" | "webmidi" | "link". No MIDI input device counts as "could
// not start" too (plug one in, press OK again). WebMidiLink always starts:
// the status line says whether an instrument app is connected yet, and its
// notes count as soon as it sends them.
async function startMidi(mode) {
  if (mode === "link") {
    updateMidiLinkStatus();
    announceMidiLink(WEB_MIDI_LINK_READY); // once, as Level 1 prescribes
    return;
  }
  if (!navigator.requestMIDIAccess) throw new InputError("midiUnsupported");
  try {
    midiAccess = await navigator.requestMIDIAccess();
  } catch (err) {
    console.error("MIDI access failed:", err);
    throw new InputError("midiDenied");
  }
  const statusEl = mode === "midi" ? midiStatusEl : webMidiStatusEl;
  midiAccess.onstatechange = () => attachMidiInputs(statusEl);
  if (attachMidiInputs(statusEl) === 0) {
    stopMidi();
    throw new InputError(mode === "midi" ? "midiNoKeyboard" : "midiNoDevice");
  }
}

function stopMidi() {
  if (midiAccess) {
    for (const input of midiAccess.inputs.values()) input.onmidimessage = null;
    midiAccess.onstatechange = null;
  }
  midiAccess = null;
  releaseAllMidiKeys();
  midiStatusEl.textContent = "";
  webMidiStatusEl.textContent = "";
}

// ---- Microphone input (pitch detection) ------------------------------------

const micStatusEl = document.getElementById("micStatus");
const micLatencyEl = document.getElementById("micLatency");
const micLatencyValueEl = document.getElementById("micLatencyValue");
const micLatencyAutoEl = document.getElementById("micLatencyAuto");

let pitchDetector = null;

// The mic latency (ms): the time between playing a note and the detector
// reporting it (device latency, sound travel, analysis window). It is set by
// the slider and, when "auto" is on, tuned from the scoring notes: the median
// of how late the scored notes were heard moves it (half way, every 8 hits).
let micLatencyMs = parseFloat(micLatencyEl.value);
const latencyResiduals = [];
const MIC_LATENCY_MAX_MS = 300;
// Only notes that just started sounding tell the latency: a note that was
// already sounding scores the moment it enters the hit window, which says
// nothing about the latency. micPresentSince: when a pitch was first heard
// without a break (seconds, performance clock), -1 while it is silent.
const MIC_ONSET_SECONDS = 0.12;
const micPresentSince = new Float64Array(128).fill(-1);

function updatePresentSince(present, now) {
  for (let note = NOTE_MIN; note <= NOTE_MAX; note++) {
    if (!present[note]) micPresentSince[note] = -1;
    else if (micPresentSince[note] < 0) micPresentSince[note] = now;
  }
}

function setMicLatency(ms) {
  micLatencyMs = Math.min(Math.max(ms, 0), MIC_LATENCY_MAX_MS);
  micLatencyEl.value = Math.round(micLatencyMs);
  micLatencyValueEl.textContent = Math.round(micLatencyMs);
}

function calibrateLatency(hits) {
  if (!micLatencyAutoEl.checked) {
    latencyResiduals.length = 0;
    return;
  }
  for (let i = 0; i < hits.length; i++) latencyResiduals.push(hits[i].residual);
  if (latencyResiduals.length < 8) return;
  const sorted = Float64Array.from(latencyResiduals).sort();
  const median = sorted[sorted.length >> 1];
  latencyResiduals.length = 0;
  // median > 0: the notes were heard later than the setting assumes
  setMicLatency(micLatencyMs + (median * 1000) / 2);
}

async function startMic() {
  const detector = new PitchDetector({
    onFrame: (frame) => {
      // The sound is heard a little after it was played.
      const time = songTime() - micLatencyMs / 1000;
      const now = performance.now() / 1000;
      updatePresentSince(frame.present, now);
      const hits = judgePresent(frame.present, frame.lag, time);
      if (hits.length > 0) {
        const onsets = [];
        for (let i = 0; i < hits.length; i++) {
          if (now - micPresentSince[hits[i].noteNumber] <= MIC_ONSET_SECONDS) {
            onsets.push(hits[i]);
          }
        }
        calibrateLatency(onsets);
      }
    },
    // the game does not show the detected pitches
    analyzer: { computePrimary: false },
  });
  try {
    await detector.start();
  } catch (err) {
    detector.stop();
    console.error("Microphone error:", err);
    // no microphone / not allowed / anything else
    if (err?.name === "NotFoundError" || err?.name === "OverconstrainedError") {
      throw new InputError("micNotFound");
    }
    if (err?.name === "NotAllowedError" || err?.name === "SecurityError") {
      throw new InputError("micDenied");
    }
    throw new InputError("micUnavailable");
  }
  pitchDetector = detector;
  micStatusEl.textContent = t("micListening");
}

function stopMic() {
  if (pitchDetector) pitchDetector.stop();
  pitchDetector = null;
  micPresentSince.fill(-1);
  micStatusEl.textContent = "";
}

micLatencyEl.addEventListener("input", () => {
  micLatencyMs = parseFloat(micLatencyEl.value);
  micLatencyValueEl.textContent = micLatencyEl.value;
  latencyResiduals.length = 0;
});

// ---- Input mode (on-screen keyboard / microphone / MIDI keyboard) ---------
// Chosen in the game settings modal. Only the chosen input is active: the
// on-screen keyboard (default), the microphone or the MIDI keyboard. The input
// is started when OK is pressed (the microphone and MIDI need the player's
// permission). When it can not be started, the reason is shown in the alert of
// the modal and the modal stays open.

const modeKeysEl = document.getElementById("modeKeys");
const modeMicEl = document.getElementById("modeMic");
const modeMidiEl = document.getElementById("modeMidi");
const modeLinkEl = document.getElementById("modeLink");
const modeWebMidiEl = document.getElementById("modeWebMidi");
const keysCardEl = document.getElementById("keysCard");
const micCardEl = document.getElementById("micCard");
const midiCardEl = document.getElementById("midiCard");
const linkCardEl = document.getElementById("linkCard");
const webMidiCardEl = document.getElementById("webMidiCard");
const micDetailsEl = document.getElementById("micDetails");
const soundDetailsEl = document.getElementById("soundDetails");
const gameStartEl = document.getElementById("gameStart");
const inputErrorEl = document.getElementById("inputError");
const inputErrorTextEl = document.getElementById("inputErrorText");
let activeMode = "keys"; // "keys" | "mic" | "midi" | "link" | "webmidi" | null (failed to start)

function selectedMode() {
  if (modeMicEl.checked) return "mic";
  if (modeMidiEl.checked) return "midi";
  if (modeLinkEl.checked) return "link";
  if (modeWebMidiEl.checked) return "webmidi";
  return "keys";
}

function showInputError(kind) {
  inputErrorTextEl.textContent = t(kind);
  inputErrorEl.hidden = false;
}

// Only the chosen side is used: the latency settings are for the microphone,
// the key sound for the on-screen keyboard (a MIDI keyboard makes its own
// sound). The chosen card is outlined.
function showModeDetails() {
  const mode = selectedMode();
  micDetailsEl.disabled = mode !== "mic";
  soundDetailsEl.disabled = mode !== "keys";
  if (mode === "link") updateMidiLinkStatus();
  for (
    const [card, name] of [
      [keysCardEl, "keys"],
      [micCardEl, "mic"],
      [midiCardEl, "midi"],
      [linkCardEl, "link"],
      [webMidiCardEl, "webmidi"],
    ]
  ) {
    card.classList.toggle("border-primary", mode === name);
    card.classList.toggle("bg-primary-subtle", mode === name);
  }
  inputErrorEl.hidden = true;
}

async function applyMode(mode) {
  if (mode === activeMode) return;
  activeMode = null;
  releaseAllKeys();
  stopMic();
  stopMidi();
  if (mode === "mic") await startMic();
  else if (mode !== "keys") await startMidi(mode);
  activeMode = mode;
  updateMidiLinkStatus(); // show/hide the main-screen badge right away
}

modeKeysEl.addEventListener("change", showModeDetails);
modeMicEl.addEventListener("change", showModeDetails);
modeMidiEl.addEventListener("change", showModeDetails);
modeLinkEl.addEventListener("change", showModeDetails);
modeWebMidiEl.addEventListener("change", showModeDetails);
gameStartEl.addEventListener("click", async () => {
  const mode = selectedMode();
  gameStartEl.disabled = true;
  inputErrorEl.hidden = true;
  try {
    await applyMode(mode);
    gameModal.hide();
  } catch (err) {
    console.error("Failed to start the input:", err);
    showInputError(
      err instanceof InputError
        ? err.kind
        : mode === "mic"
        ? "micUnavailable"
        : "midiDenied",
    );
  } finally {
    gameStartEl.disabled = false;
  }
});
showModeDetails();
gameStartEl.disabled = false; // everything above is ready

updateGameUI();

// ---- UI events -----------------------------------------------------------

document.getElementById("toggleDarkMode").onclick = toggleDarkMode;
document.getElementById("lang").onchange = changeLang;

document.getElementById("selectFile").addEventListener(
  "click",
  () => document.getElementById("inputFile").click(),
);
document.getElementById("inputFile").addEventListener("change", (e) => {
  loadFile(e.target.files[0]);
  e.target.value = "";
});
document.addEventListener("paste", (e) => {
  const f = e.clipboardData?.items[0]?.getAsFile();
  if (f) loadFile(f);
});

const selectPanel = document.getElementById("selectPanel");
let dragN = 0;
selectPanel.addEventListener("dragenter", (e) => {
  e.preventDefault();
  if (++dragN === 1) {
    selectPanel.classList.add("drag-active");
  }
});
selectPanel.addEventListener("dragleave", (e) => {
  e.preventDefault();
  if (--dragN === 0) {
    selectPanel.classList.remove("drag-active");
  }
});
selectPanel.addEventListener("dragover", (e) => {
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
});
selectPanel.addEventListener("drop", (e) => {
  e.preventDefault();
  dragN = 0;
  selectPanel.classList.remove("drag-active");
  loadFile(e.dataTransfer.files[0]);
});

loadMIDIFromQuery();

// ---- Video recording -------------------------------------------------------
// Ported from piano-visualizer: composite the background image/video, the
// visualizer canvases and the score number, with audio. The audio is taken
// from midy.masterVolume (before songGate), so the recording always has the
// song even while the speaker output is muted; the key-click sound is
// included too. Settings UI is the Record section in the HTML.

let mediaRecorder = null;
let recordedChunks = [];
let recordRafId = null;
let recordStreamDest = null;
let isRecording = false;
let isConverting = false;
const recordCanvas = document.createElement("canvas");
const recordCtx = recordCanvas.getContext("2d");

function isMp4RecordingSupported() {
  if (typeof MediaRecorder === "undefined" || !MediaRecorder.isTypeSupported) {
    return false;
  }
  const mp4Candidates = [
    "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
    "video/mp4;codecs=avc1.42E01E",
    "video/mp4",
  ];
  return mp4Candidates.some((t) => MediaRecorder.isTypeSupported(t));
}

function getSupportedMimeType(preferMp4 = false) {
  if (typeof MediaRecorder === "undefined" || !MediaRecorder.isTypeSupported) {
    return "";
  }
  const mp4 = [
    "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
    "video/mp4;codecs=avc1.42E01E",
    "video/mp4",
  ];
  const webm = [
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm;codecs=vp9",
    "video/webm;codecs=vp8",
    "video/webm",
  ];
  const candidates = preferMp4 ? [...mp4, ...webm] : webm;
  return candidates.find((t) => MediaRecorder.isTypeSupported(t)) ?? "";
}

function getRecordSize() {
  const baseW = mainCanvas.clientWidth;
  const baseH = mainCanvas.clientHeight;
  const res = document.getElementById("recordResolution").value;
  if (res === "720" || res === "1080") {
    const targetH = Number(res);
    return { w: Math.round(baseW * targetH / baseH), h: targetH };
  }
  const scale = parseFloat(res) || 1;
  return { w: Math.round(baseW * scale), h: Math.round(baseH * scale) };
}

function drawCover(ctx, media, dw, dh) {
  const sw = media.videoWidth || media.naturalWidth || media.width;
  const sh = media.videoHeight || media.naturalHeight || media.height;
  if (!sw || !sh) return;
  const scale = Math.max(dw / sw, dh / sh);
  const tw = sw * scale;
  const th = sh * scale;
  ctx.drawImage(media, (dw - tw) / 2, (dh - th) / 2, tw, th);
}

function drawRecordFrame() {
  const { w, h } = getRecordSize();
  if (recordCanvas.width !== w || recordCanvas.height !== h) {
    recordCanvas.width = w;
    recordCanvas.height = h;
  }
  recordCtx.fillStyle = "#000";
  recordCtx.fillRect(0, 0, w, h);
  const bgImage = viz.backgroundImageEl;
  const bgVideo = viz.backgroundVideoEl;
  if (!bgImage.hidden && bgImage.complete && bgImage.naturalWidth) {
    drawCover(recordCtx, bgImage, w, h);
  } else if (!bgVideo.hidden && bgVideo.readyState >= 2) {
    drawCover(recordCtx, bgVideo, w, h);
  }
  for (
    const c of [
      viz.mainCanvas,
      viz.particleCanvas,
      viz.keyboardCanvas,
      viz.lineCanvas,
    ]
  ) {
    if (c.style.display === "none") continue;
    try {
      recordCtx.drawImage(c, 0, 0, w, h);
    } catch { /* ignore */ }
  }
  // The score number, as on screen.
  recordCtx.fillStyle = "rgba(255,255,255,0.9)";
  recordCtx.font = `700 ${Math.round(h * 0.16)}px sans-serif`;
  recordCtx.textAlign = "center";
  recordCtx.textBaseline = "middle";
  recordCtx.fillText(String(game.score), w / 2, h / 2);
}

/**
 * Re-mux MP4 for X: copy video, re-encode audio to AAC only.
 *
 *   ffmpeg -i in.mp4 -c:v copy -c:a aac -b:a 128k -ar 44100 -ac 2 \
 *     -movflags +faststart out.mp4
 *
 * Video is never re-encoded (no H.264 encode / license / time cost).
 * Source is expected to already be MP4 from MediaRecorder.
 */
async function convertToAacForX(inputBlob) {
  // Prefer native WebCodecs AAC. Only if missing, lazy-load the WASM polyfill.
  // Absolute URL import keeps aac-encoder out of the main bundle; importmap makes
  // its bare "mediabunny" resolve to the same module instance as this file.
  if (!(await canEncodeAudio("aac"))) {
    try {
      const { registerAacEncoder } = await import(MEDIABUNNY_AAC_ENCODER_URL);
      registerAacEncoder();
    } catch (e) {
      console.warn("Could not load @mediabunny/aac-encoder:", e);
      throw new Error(
        "AAC encoding is unavailable: native WebCodecs AAC is missing and the mediabunny AAC polyfill failed to load. " +
          (e?.message || String(e)),
      );
    }
    if (!(await canEncodeAudio("aac"))) {
      throw new Error(
        "AAC polyfill loaded but canEncodeAudio('aac') is still false (mediabunny instance mismatch?).",
      );
    }
  }

  const input = new Input({
    source: new BlobSource(inputBlob),
    formats: ALL_FORMATS,
  });

  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: "in-memory" }),
    target: new BufferTarget(),
  });

  const conversion = await Conversion.init({
    input,
    output,
    // Do NOT set video options → mediabunny copies the video bitstream as-is.
    audio: {
      codec: "aac",
      bitrate: 128_000,
      sampleRate: 44_100,
      numberOfChannels: 2,
      forceTranscode: true,
    },
  });

  if (!conversion.isValid) {
    const reasons = (conversion.discardedTracks || [])
      .map((t) => `${t.type}: ${t.reason}`)
      .join("; ");
    throw new Error(
      "Conversion invalid" + (reasons ? `: ${reasons}` : ""),
    );
  }

  const discardedAudio = (conversion.discardedTracks || []).filter(
    (t) => t.type === "audio" || t.track?.type === "audio",
  );
  if (discardedAudio.length) {
    throw new Error(
      "Audio track discarded: " +
        discardedAudio.map((t) => t.reason || "unknown").join("; "),
    );
  }

  await conversion.execute();
  const buffer = output.target.buffer;
  if (!buffer || buffer.byteLength < 32) {
    throw new Error("Conversion produced an empty file.");
  }
  return new Blob([buffer], { type: "video/mp4" });
}

async function startRecording() {
  if (isRecording || isConverting) return false;
  if (audioContext.state === "suspended") await audioContext.resume();
  const formatEl = document.getElementById("recordFormat");
  const aacForX = document.getElementById("recordAacForX")?.checked;
  // AAC path requires MP4 so video can be bitstream-copied (no H.264 re-encode).
  // (Checkbox is only visible when Format is MP4.)
  const preferMp4 = formatEl?.value === "mp4" || aacForX;
  const mimeType = getSupportedMimeType(preferMp4);
  if (!mimeType) {
    alert(t("alertNoMediaRecorder"));
    return false;
  }
  if (aacForX && !mimeType.startsWith("video/mp4")) {
    alert(t("alertAacNeedsMp4").replace("{type}", mimeType || "(none)"));
    return false;
  }
  const fps = parseInt(document.getElementById("recordFps").value, 10) || 30;
  const videoBitsPerSecond =
    parseInt(document.getElementById("recordQuality").value, 10) || 8_000_000;
  drawRecordFrame();
  recordRafId = requestAnimationFrame(function loop() {
    drawRecordFrame();
    recordRafId = requestAnimationFrame(loop);
  });
  recordStreamDest = audioContext.createMediaStreamDestination();
  midy.masterVolume.connect(recordStreamDest);
  keyMidy.masterVolume.connect(recordStreamDest);
  const stream = new MediaStream([
    ...recordCanvas.captureStream(fps).getVideoTracks(),
    ...recordStreamDest.stream.getAudioTracks(),
  ]);
  recordedChunks = [];
  mediaRecorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond });
  mediaRecorder.ondataavailable = (e) => {
    if (e.data.size > 0) recordedChunks.push(e.data);
  };
  mediaRecorder.onstop = async () => {
    const btn = document.getElementById("recordBtn");
    try {
      const actualMime = mediaRecorder?.mimeType || mimeType;
      let ext = actualMime.startsWith("video/mp4") ? "mp4" : "webm";
      let blob = new Blob(recordedChunks, { type: actualMime });
      if (aacForX) {
        isConverting = true;
        if (btn) {
          btn.disabled = true;
          btn.textContent = t("recordConverting");
        }
        try {
          blob = await convertToAacForX(blob);
          ext = "mp4";
        } catch (err) {
          console.error("AAC conversion failed, downloading original:", err);
          alert(
            t("alertAacFailed").replace("{error}", err?.message || String(err)),
          );
        }
      }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `pianoroll-trainer-${Date.now()}.${ext}`;
      a.click();
    } finally {
      // stopRecording() already reset the label once, but the converting
      // label above overwrites it; always return to the idle state here.
      isConverting = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = t("recordStart");
      }
    }
  };
  mediaRecorder.start(250);
  isRecording = true;
  document.getElementById("recordBtn").textContent = t("recordStop");
  return true;
}

function stopRecording() {
  if (!isRecording) return;
  isRecording = false;
  cancelAnimationFrame(recordRafId);
  recordRafId = null;
  mediaRecorder?.stop();
  midy.masterVolume.disconnect(recordStreamDest);
  keyMidy.masterVolume.disconnect(recordStreamDest);
  recordStreamDest = null;
  document.getElementById("recordBtn").textContent = t("recordStart");
}

// Show MP4 option only when MediaRecorder natively supports video/mp4.
// AAC checkbox is only relevant for MP4 (WebM cannot carry AAC for X).
(function initRecordFormatOptions() {
  const formatEl = document.getElementById("recordFormat");
  if (!formatEl) return;
  const mp4Option = formatEl.querySelector('option[value="mp4"]');
  const aacLabel = document.getElementById("recordAacForXLabel");
  const aacCheck = document.getElementById("recordAacForX");

  function syncAacVisibility() {
    const isMp4 = formatEl.value === "mp4";
    // Use Bootstrap d-none: author CSS (d-block / form-check) overrides the
    // HTML `hidden` attribute, so the checkbox stayed visible on WebM.
    if (aacLabel) {
      aacLabel.classList.toggle("d-none", !isMp4);
      aacLabel.classList.toggle("d-block", isMp4);
    }
    if (!isMp4 && aacCheck) aacCheck.checked = false;
  }

  if (mp4Option) {
    if (isMp4RecordingSupported()) {
      mp4Option.hidden = false;
      mp4Option.disabled = false;
      // Prefer MP4 when available (better for X / social upload)
      formatEl.value = "mp4";
    } else {
      mp4Option.hidden = true;
      mp4Option.disabled = true;
      formatEl.value = "webm";
    }
  }

  formatEl.addEventListener("change", syncAacVisibility);
  syncAacVisibility();
})();

document.getElementById("recordBtn").addEventListener("click", () => {
  if (isRecording) stopRecording();
  else startRecording();
});

// ---- Auto-play (demo) ------------------------------------------------------
// Presses each note at its start time (key light + score), with a small
// deterministic timing wobble so it does not look mechanical.
// The UI is the single #autoPlayPanel element in the HTML: it carries
// class "d-none" by default; remove that class (or open with ?demo) to
// show it, add "d-none" back to hide it again.

let autoPlayTimer = null;
let autoNextNote = 0;
const autoHeld = new Map(); // noteNumber -> release song time

function startAutoPlay() {
  if (autoPlayTimer !== null) return;
  autoNextNote = 0;
  while (
    autoNextNote < scoreNotes.length &&
    scoreNotes[autoNextNote].startTime < songTime()
  ) autoNextNote++;
  const wobble = (i) => (((i * 2654435761) % 1000) / 1000 - 0.4) * 0.06;
  let lastAutoT = songTime();
  autoPlayTimer = setInterval(() => {
    const t = songTime();
    if (t < lastAutoT - 0.1) {
      // seeked back: press the notes from the new position again
      autoNextNote = 0;
      while (
        autoNextNote < scoreNotes.length &&
        scoreNotes[autoNextNote].startTime < t
      ) autoNextNote++;
    }
    lastAutoT = t;
    while (
      autoNextNote < scoreNotes.length &&
      scoreNotes[autoNextNote].startTime + wobble(autoNextNote) <= t
    ) {
      const note = scoreNotes[autoNextNote++];
      setUserKey(note.noteNumber, USER_KEY_COLOR);
      judgeInput(note.noteNumber, t);
      autoHeld.set(note.noteNumber, t + 0.3);
    }
    for (const [noteNumber, releaseAt] of autoHeld) {
      if (releaseAt <= t) {
        autoHeld.delete(noteNumber);
        setUserKey(noteNumber, null);
      }
    }
  }, 16);
  document.getElementById("autoPlayBtn").textContent = "⏹ Auto-play";
}

function stopAutoPlay() {
  if (autoPlayTimer === null) return;
  clearInterval(autoPlayTimer);
  autoPlayTimer = null;
  for (const noteNumber of autoHeld.keys()) setUserKey(noteNumber, null);
  autoHeld.clear();
  document.getElementById("autoPlayBtn").textContent = "▶ Auto-play";
}

document.getElementById("autoPlayBtn").addEventListener("click", () => {
  if (autoPlayTimer !== null) stopAutoPlay();
  else startAutoPlay();
});

// ?demo shows the auto-play UI. Song, background and recording are set
// up manually. Any value works
// (?demo=record is treated the same as ?demo).
if (new URLSearchParams(location.search).get("demo") !== null) {
  document.getElementById("autoPlayPanel").classList.remove("d-none");
}
