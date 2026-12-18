import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// The Foundry globals are installed by runtime-boundaries.test.js, which
// run-tests.js imports first.
const { formatVolumePercent, mapLegacyVolumeConfig } = await import("../scripts/core-helpers.js");
const { Mixer } = await import("../scripts/volume/mixer.js");
const { createDuckApi, createVolumeApi, registerVolumeApiHooks } = await import("../scripts/volume/volume-api.js");
const { attachVolumeHints, handleVolumeWheel, syncVolumeReadout, commitVolumePercent, handleVolumeKey } = await import("../scripts/volume/volume-controls.js");
const { API } = await import("../scripts/api.js");

const MODULE_ID = "the-sound-of-silence";
const curve = (position) => Math.pow(position, 1.5);
const uncurve = (gain) => Math.pow(gain, 1 / 1.5);
const close = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-9, message ?? `${actual} != ${expected}`);

let nextId = 0;

function makePlaylist(flags = {}, { isOwner = true, channel = "music" } = {}) {
  const id = `volume-api-${nextId++}`;
  const writes = [];
  return Object.assign(new Playlist(), {
    id, name: id, channel, isOwner, writes, flags,
    sounds: new Map(),
    getFlag: (_scope, key) => flags[key],
    setFlag: async (_scope, key, value) => { writes.push([key, value]); flags[key] = value; },
    update: async (data) => { writes.push(data); },
  });
}

function makeSound(playlist, { volume = 0.5, flags = {}, isOwner = true } = {}) {
  const id = `sound-${nextId++}`;
  const updates = [];
  const sound = Object.assign(new PlaylistSound(), {
    id, name: id, parent: playlist, volume, isOwner, updates,
    getFlag: (_scope, key) => flags[key],
    update: async (data) => { updates.push(data); Object.assign(sound, data); },
  });
  playlist.sounds.set(id, sound);
  return sound;
}

function withWorld(t, { isGM = true, settings = {} } = {}) {
  const previous = {
    user: game.user, settings: game.settings, helper: foundry.audio.AudioHelper, notifications: ui.notifications,
  };
  const store = { globalPlaylistVolume: 0.5, globalAmbientVolume: 0.25, ...settings };
  const writes = [];
  game.user = { id: "u1", isGM, active: true };
  game.settings = {
    get: (_scope, key) => store[key],
    set: async (_scope, key, value) => { writes.push([key, value]); store[key] = value; },
  };
  foundry.audio.AudioHelper = { inputToVolume: curve, volumeToInput: uncurve };
  t.after(() => {
    for (const key of Mixer.duck.holds()) Mixer.duck.release(key, { fadeMs: 0 });
    game.user = previous.user;
    game.settings = previous.settings;
    foundry.audio.AudioHelper = previous.helper;
    ui.notifications = previous.notifications;
  });
  return { store, writes };
}

function recordHook(t, name) {
  const calls = [];
  const callback = Hooks.on(`${MODULE_ID}.${name}`, (payload) => calls.push(payload));
  t.after(() => Hooks.off(`${MODULE_ID}.${name}`, callback));
  return calls;
}

test("configuration written for normalization sets Playlist Volume", () => {
  assert.deepEqual(
    mapLegacyVolumeConfig({ volumeNormalizationEnabled: true, normalizedVolume: 0.6, crossfade: true }),
    { playlistVolume: 0.6, crossfade: true }
  );
  assert.deepEqual(
    mapLegacyVolumeConfig({ normalizedVolume: 0.6, playlistVolume: 0.2 }),
    { playlistVolume: 0.2 },
    "the current key wins"
  );
  assert.deepEqual(mapLegacyVolumeConfig({ volumeNormalizationEnabled: false }), {});
  assert.deepEqual(mapLegacyVolumeConfig({ fadeIn: 500 }), { fadeIn: 500 });

  const legacy = { volumeNormalizationEnabled: true, normalizedVolume: 0.6 };
  assert.deepEqual(mapLegacyVolumeConfig(legacy, { legacy: true }), legacy, "an unconverted playlist keeps its keys");
  assert.notEqual(mapLegacyVolumeConfig(legacy, { legacy: true }), legacy, "the input is not reused");
});

test("the public playlist config maps the old keys both ways", async (t) => {
  withWorld(t);
  const playlist = makePlaylist({ playlistVolume: 0.3, normalizedVolume: 0.9 });
  assert.equal(API.getPlaylistConfig(playlist).normalizedVolume, 0.3, "the old key reads the current level");
  assert.equal(API.getPlaylistConfig(playlist).playlistVolume, 0.3);

  await API.updatePlaylistConfig(playlist, { volumeNormalizationEnabled: true, normalizedVolume: 7 });
  assert.deepEqual(playlist.writes, [{ [`flags.${MODULE_ID}`]: { playlistVolume: 1 } }]);

  const legacy = makePlaylist({ volumeNormalizationEnabled: true, normalizedVolume: 0.4, playlistVolume: 1 });
  assert.equal(API.getPlaylistConfig(legacy).normalizedVolume, 0.4);
  await API.updatePlaylistConfig(legacy, { normalizedVolume: 0.5 });
  assert.deepEqual(legacy.writes, [{ [`flags.${MODULE_ID}`]: { normalizedVolume: 0.5 } }]);
});

test("percent readouts round a slider position", () => {
  assert.equal(formatVolumePercent(0.4), "40%");
  assert.equal(formatVolumePercent(0.005), "1%");
  assert.equal(formatVolumePercent(1), "100%");
  assert.equal(formatVolumePercent(3), "100%");
  assert.equal(formatVolumePercent("x"), "0%");

  const readout = { value: "" };
  const column = { querySelector: (selector) => selector === ".sos-vol-percent" ? readout : null };
  const picker = { closest: (selector) => selector === ".sos-volume-col" ? column : null };
  syncVolumeReadout(picker, 0.65);
  assert.equal(readout.value, "65");
  syncVolumeReadout(picker, NaN);
  assert.equal(readout.value, "65", "an unusable value leaves the readout alone");
  syncVolumeReadout({ closest: () => null }, 0.2);
});

test("api.volume reads and writes slider positions", async (t) => {
  withWorld(t);
  const volume = createVolumeApi();
  const playlist = makePlaylist({ playlistVolume: 0.5 });
  const sound = makeSound(playlist, { volume: curve(0.4) });

  close(volume.getTrack(sound), 0.4);
  assert.equal(volume.getPlaylist(playlist), 0.5);
  assert.equal(volume.getPlaylist(makePlaylist()), 1, "an unset Playlist Volume is full");

  close(await volume.setTrack(sound, 0.8), 0.8, "the saved position comes back");
  assert.equal(sound.updates.length, 1);
  close(sound.updates[0].volume, curve(0.8), "the document stores gain");

  assert.equal(await volume.setPlaylist(playlist, 0.25), 0.25);
  assert.deepEqual(playlist.writes, [["playlistVolume", 0.25]]);
});

test("api.volume refuses bad input, other people's documents and unconverted playlists", async (t) => {
  withWorld(t);
  const volume = createVolumeApi();
  const playlist = makePlaylist({ playlistVolume: 0.5 });
  const sound = makeSound(playlist);

  assert.throws(() => volume.getTrack({}), TypeError);
  assert.throws(() => volume.getPlaylist(sound), TypeError);
  assert.throws(() => volume.describe(playlist), TypeError);
  for (const bad of [-0.1, 1.1, "0.5", NaN, undefined]) {
    await assert.rejects(volume.setTrack(sound, bad), RangeError);
    await assert.rejects(volume.setPlaylist(playlist, bad), RangeError);
  }

  const theirs = makePlaylist({}, { isOwner: false });
  await assert.rejects(volume.setPlaylist(theirs, 0.5), /owner/);
  await assert.rejects(volume.setTrack(makeSound(theirs, { isOwner: false }), 0.5), /owner/);

  const legacy = makePlaylist({ volumeNormalizationEnabled: true, normalizedVolume: 0.4 });
  assert.equal(volume.getPlaylist(legacy), 0.4, "an unconverted playlist reports its old level");
  await assert.rejects(volume.setPlaylist(legacy, 0.5), /normalization/);
  await assert.rejects(volume.setTrack(makeSound(legacy), 0.5), /normalization/);
  close(await volume.setTrack(makeSound(legacy, { flags: { allowVolumeOverride: true } }), 0.5), 0.5);
  assert.deepEqual([sound.updates, playlist.writes, legacy.writes], [[], [], []]);
});

test("api.volume.describe multiplies the stages a track passes through", (t) => {
  withWorld(t);
  const volume = createVolumeApi();
  const playlist = makePlaylist({ playlistVolume: 0.5 });
  const sound = makeSound(playlist, { volume: 0.8 });

  let stages = volume.describe(sound);
  assert.deepEqual(
    { track: stages.track, duck: stages.duck, channel: stages.channel },
    { track: 0.8, duck: 1, channel: 0.5 }
  );
  close(stages.playlist, curve(0.5));
  close(stages.gain, 0.8 * curve(0.5) * 0.5);

  Mixer.duck.hold("narration", { level: 0.25, fadeMs: 0 });
  stages = volume.describe(sound);
  assert.equal(stages.duck, 0.25);
  close(stages.gain, 0.8 * curve(0.5) * 0.25 * 0.5);

  const direct = makeSound(playlist, { volume: 0.8, flags: { allowVolumeOverride: true } });
  assert.equal(volume.describe(direct).playlist, 1, "a track that ignores Playlist Volume");

  const ambience = makeSound(makePlaylist({}, { channel: "environment" }), { volume: 1 });
  assert.deepEqual(volume.describe(ambience), { track: 1, playlist: 1, duck: 1, channel: 0.25, gain: 0.25 });

  // Foundry leaves a sound's own channel blank when it follows its playlist.
  sound.channel = "";
  assert.equal(volume.describe(sound).channel, 0.5);
  assert.equal(volume.describe(sound).duck, 0.25);
  sound.channel = "environment";
  assert.deepEqual([volume.describe(sound).channel, volume.describe(sound).duck], [0.25, 1], "a sound's own channel wins");
});

test("api.duck holds this client by name and ignores former world settings", (t) => {
  const { writes } = withWorld(t, { settings: { duckActive: true, duckLevel: 0 } });
  const duck = createDuckApi();
  assert.equal(duck.state().active, false);
  let state = duck.hold("narration");
  close(state.level, curve(0.4), "default level");
  assert.deepEqual(state.holds, ["narration"]);
  assert.deepEqual(state.settings, { level: 0.4, fadeMs: 500 });
  assert.equal(state.active, true);

  state = duck.hold("stinger", { level: 0.2, fadeMs: 0 });
  close(state.level, curve(0.2));
  state = duck.release("stinger", { fadeMs: 0 });
  close(state.level, curve(0.4));
  assert.equal(duck.release("narration").level, 1);
  assert.deepEqual(duck.state().holds, []);
  assert.equal(duck.state().active, false);
  assert.deepEqual(writes, []);
  assert.throws(() => duck.hold(""), TypeError);
  assert.throws(() => duck.hold("x", { level: 2 }), RangeError);
});

test("a player can hold their own client", (t) => {
  const { writes } = withWorld(t, { isGM: false });
  const duck = createDuckApi();
  close(duck.hold("my-sound", { level: 0.5, fadeMs: 0 }).level, curve(0.5));
  assert.deepEqual(writes, []);
});

test("duckChanged fires when the level or the holds change, and not otherwise", (t) => {
  withWorld(t);
  const calls = recordHook(t, "duckChanged");

  Mixer.duck.hold("a", { level: 0.5, fadeMs: 200 });
  Mixer.duck.hold("a", { level: 0.5, fadeMs: 200 });
  Mixer.duck.release("missing", { fadeMs: 0 });
  assert.deepEqual(calls, [{ ducked: true, level: 0.5, holds: ["a"], fadeMs: 200 }]);

  Mixer.duck.hold("b", { level: 0.8, fadeMs: 0 });
  assert.deepEqual(calls[1], { ducked: true, level: 0.5, holds: ["a", "b"], fadeMs: 0 }, "a new hold is reported even at the same level");
  Mixer.duck.release("a", { fadeMs: 0 });
  Mixer.duck.release("b", { fadeMs: 0 });
  assert.deepEqual(calls[3], { ducked: false, level: 1, holds: [], fadeMs: 0 });
  assert.equal(calls.length, 4);
});

test("volumeChanged reports saved track and playlist changes", (t) => {
  withWorld(t);
  const calls = recordHook(t, "volumeChanged");

  // Collect the handlers without leaving them on the shared test hook bus.
  const handlers = {};
  const originalOn = Hooks.on;
  Hooks.on = (name, callback) => { handlers[name] = callback; };
  try {
    registerVolumeApiHooks();
  } finally {
    Hooks.on = originalOn;
  }

  const playlist = makePlaylist({ playlistVolume: 0.5 });
  const sound = makeSound(playlist, { volume: curve(0.4) });

  handlers.updatePlaylist(playlist, { flags: { [MODULE_ID]: { playlistVolume: 0.5 } } }, {}, "gm-id");
  handlers.updatePlaylist(playlist, { flags: { [MODULE_ID]: { crossfade: true } } }, {}, "gm-id");
  handlers.updatePlaylist(playlist, { name: "renamed" }, {}, "gm-id");
  assert.equal(calls.length, 1);
  assert.deepEqual(
    { type: calls[0].type, playlist: calls[0].playlist, sound: calls[0].sound, position: calls[0].position, userId: calls[0].userId },
    { type: "playlist", playlist, sound: null, position: 0.5, userId: "gm-id" }
  );
  close(calls[0].gain, curve(0.5));

  handlers.updatePlaylistSound(sound, { volume: curve(0.4) }, {}, "gm-id");
  handlers.updatePlaylistSound(sound, { playing: true }, {}, "gm-id");
  assert.equal(calls.length, 2);
  assert.deepEqual([calls[1].type, calls[1].sound, calls[1].playlist], ["track", sound, playlist]);
  close(calls[1].position, 0.4);
  close(calls[1].gain, curve(0.4));

  // A whole-playlist write, such as the conversion from normalization.
  handlers.updatePlaylist(playlist, { sounds: [{ _id: sound.id, volume: 1 }, { _id: "gone", volume: 1 }, { _id: sound.id, playing: true }] }, {}, "gm-id");
  assert.equal(calls.length, 3);
  assert.equal(calls[2].sound, sound);
});

test("the API exposes the volume and duck groups and their events", (t) => {
  withWorld(t);
  assert.deepEqual(Object.keys(API.volume).sort(), ["describe", "getPlaylist", "getTrack", "setPlaylist", "setTrack"]);
  assert.deepEqual(Object.keys(API.duck).sort(), ["hold", "release", "state"]);

  for (const event of ["volumeChanged", "duckChanged"]) {
    const hook = API.on(event, () => {});
    assert.equal(hook.hookName, `${MODULE_ID}.${event}`);
    API.off(hook);
  }
});

test("the automation lists the volume scenarios and they create only owned fixtures", async () => {
  const { createPlaybackAutomation, getPlaybackFixtureCounts } = await import("../scripts/diagnostics-playback-automation.js");
  const {
    getPlaybackAutomationScenarios,
    getClientSyncAutomationScenarios,
  } = await import("../scripts/diagnostics-playback-automation.js");
  const { VOLUME_PLAYBACK_SCENARIOS, VOLUME_SYNC_SCENARIOS } = await import("../scripts/diagnostics-volume-scenarios.js");

  assert.deepEqual([...VOLUME_PLAYBACK_SCENARIOS], ["volume", "duck", "volumeMigration"]);
  assert.deepEqual([...VOLUME_SYNC_SCENARIOS], ["volumeReplication"]);
  for (const name of VOLUME_PLAYBACK_SCENARIOS) assert.ok(getPlaybackAutomationScenarios().includes(name), name);
  for (const name of VOLUME_SYNC_SCENARIOS) assert.ok(getClientSyncAutomationScenarios().includes(name), name);
  assert.equal(typeof createPlaybackAutomation, "function");
  assert.equal(typeof getPlaybackFixtureCounts, "function");

  // Fixtures must come from the automation's own helpers, which mark and
  // prefix them, and world settings must stay untouched.
  const source = await readFile(new URL("../scripts/diagnostics-volume-scenarios.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /Playlist\.create\(|\.delete\(|game\.settings\.set\(/);
  assert.equal((source.match(/tools\.createFixturePlaylist\(/g) ?? []).length, 4);
  assert.doesNotMatch(source, /tools\.setGameSetting\(/);
});

test("the volume sliders show who hears them and a percent, and the personal styles are gone", async () => {
  const template = await readFile(new URL("../templates/sos-sound-content.hbs", import.meta.url), "utf8");
  const playlist = await readFile(new URL("../templates/sos-playlist-volume.hbs", import.meta.url), "utf8");
  const track = await readFile(new URL("../templates/sos-track-volume.hbs", import.meta.url), "utf8");
  assert.match(template, /<details class="sos-track-level">[\s\S]*sos-track-volume\.hbs[\s\S]*<\/details>/);
  assert.match(template, /sos.ignoresPlaylistVolume/);
  assert.match(template, /sos.pairedVolumes[\s\S]*sos-classic-volumes/);
  assert.match(track, /sos.volumeAudience.everyone[\s\S]*resetTrackVolume/);
  for (const source of [playlist, template]) assert.match(source, /data-sos-volume-hint=".*playlistVolumeHint.*">.*Everyone/);
  assert.match(track, /#if sos.trackVolumeHint}} data-sos-volume-hint=/);
  assert.doesNotMatch(template, /<summary[^>]*data-tooltip/);
  for (const source of [playlist, track]) {
    assert.match(source, /class="sos-vol-percent" min="0" max="100" step="1"/);
    assert.match(source, /step="0.01"/);
    assert.doesNotMatch(source, /<(?:div|span|range-picker|input)\b[^>]*data-tooltip/);
  }

  const panel = await readFile(new URL("../scripts/currently-playing.js", import.meta.url), "utf8");
  assert.match(panel, /volumeAudience: ps\.isOwner \? VOLUME_AUDIENCE\.everyone : VOLUME_AUDIENCE\.onlyYou/);
  assert.match(panel, /label: "Everyone"/);
  assert.match(panel, /label: "Only you"/);

  const styles = await readFile(new URL("../styles/currently-playing.css", import.meta.url), "utf8");
  assert.doesNotMatch(styles, /sos-personal/);
});

test("volume hints survive rerenders and do not toggle the native header", (t) => {
  const previous = game.tooltip;
  t.after(() => { game.tooltip = previous; });
  game.tooltip = {
    activate(button) { this.element = button; },
    deactivate() { this.element = null; },
  };
  const parent = () => ({
    dataset: {},
    children: [],
    ownerDocument: {
      createElement: () => Object.assign(new EventTarget(), {
        dataset: {},
        setAttribute(name, value) { this[name] = value; },
      }),
    },
    querySelector() { return this.children[0]; },
    append(child) { this.children.push(child); },
  });
  const header = parent();
  const shared = parent();
  shared.dataset.sosVolumeHint = "Volume changes here affect everyone.";
  const root = { querySelector: () => header, querySelectorAll: () => [shared] };
  attachVolumeHints(root);
  attachVolumeHints(root);
  assert.equal(header.children.length, 1);
  assert.equal(shared.children.length, 1);
  const [info] = header.children;
  assert.match(info["aria-label"], /without affecting other players/);
  assert.equal(info.dataset.tooltip, "");
  assert.equal(shared.dataset.tooltip, undefined);
  assert.equal(shared.dataset.tooltipText, undefined);
  assert.equal(shared.children[0].dataset.tooltip, "");
  assert.equal(shared.children[0]["aria-label"], shared.dataset.sosVolumeHint);
  const click = new Event("click", { bubbles: true });
  info.dispatchEvent(click);
  assert.equal(click.cancelBubble, true);
  assert.equal(game.tooltip.element, info);
  shared.children[0].dispatchEvent(new Event("focus"));
  info.dispatchEvent(new Event("blur"));
  assert.equal(game.tooltip.element, shared.children[0]);
  shared.children[0].dispatchEvent(new Event("blur"));
  assert.equal(game.tooltip.element, null);
});

test("wheel moves volume by five points once, without rounding fine adjustments to multiples of five", () => {
  const writes = [];
  const picker = { set value(v) { writes.push(v); } };
  const input = { matches: () => true, closest: () => picker };
  const wheel = (valueAsNumber, deltaY, consumed = true) => {
    input.valueAsNumber = valueAsNumber;
    const event = new Event("wheel", { bubbles: true, cancelable: true });
    Object.assign(event, { deltaY });
    Object.defineProperty(event, "target", { value: input });
    assert.equal(handleVolumeWheel(event), consumed);
    assert.equal(event.defaultPrevented, consumed);
    assert.equal(event.cancelBubble, consumed);
  };
  wheel(0.32, -120);
  wheel(0.37, 1);
  wheel(0.98, -1);
  wheel(0.02, 100);
  wheel(1, -1);
  wheel(0, 1);
  wheel(0.5, 0, false);
  input.readOnly = true;
  wheel(0.5, 1, false);
  input.readOnly = false;
  picker.disabled = true;
  wheel(0.5, -1, false);
  picker.disabled = false;
  input.matches = () => false;
  wheel(0.5, 1, false);
  assert.deepEqual(writes, [0.37, 0.32, 1, 0]);
});

test("percent entry uses the picker and respects locks, invalid values and Escape", () => {
  const writes = [];
  const col = { querySelector: sel => sel === "range-picker" ? picker : input };
  const picker = {
    closest: () => col, get value() { return writes.at(-1) ?? 0.5; },
    set value(value) { writes.push(value); },
  };
  const input = {
    matches: () => true, closest: () => col, validity: { valid: true }, valueAsNumber: 73,
    blur() { this.blurred = true; },
  };
  const event = { target: input, preventDefault() {}, stopPropagation() {} };
  commitVolumePercent(event);
  assert.deepEqual(writes, [0.73]);
  input.validity.valid = false;
  input.value = "150";
  commitVolumePercent(event);
  assert.equal(input.value, "73");
  input.validity.valid = true;
  picker.disabled = true;
  commitVolumePercent(event);
  assert.equal(writes.length, 1);
  picker.disabled = false;
  input.value = "8";
  handleVolumeKey({ ...event, key: "Escape" });
  assert.equal(input.value, "73");
  assert.ok(input.blurred);
});
