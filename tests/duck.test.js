import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// The Foundry globals are installed by runtime-boundaries.test.js, which
// run-tests.js imports first.
const { normalizeDuckSettings } = await import("../scripts/core-helpers.js");
const { Mixer } = await import("../scripts/volume/mixer.js");
const { Duck, DUCK_DEFAULTS, GM_DUCK_KEY, registerDuckKeybinding, bootstrapDuck } =
  await import("../scripts/volume/duck.js");
const { registerSettings } = await import("../scripts/settings.js");

const curve = (position) => Math.pow(position, 1.5);

function makeParam(value = 1) {
  return {
    value,
    events: [],
    cancelScheduledValues(time) { this.events.push(["cancel", time]); },
    setValueAtTime(next, time) { this.value = next; this.events.push(["set", next, time]); },
    linearRampToValueAtTime(next, time) { this.value = next; this.events.push(["ramp", next, time]); },
  };
}

function makeNode(context) {
  return { context, gain: makeParam(1), outputs: [], connect(target) { this.outputs.push(target); }, disconnect() {} };
}

function makeContext() {
  const context = { currentTime: 0, destination: {} };
  context.createGain = () => makeNode(context);
  context.gainNode = makeNode(context);
  return context;
}

/**
 * Install a world for one test: a user, the three Duck settings, a music
 * context with one routed track, and Foundry's slider curve.
 */
function withWorld(t, { isGM = true, values = {} } = {}) {
  const previous = {
    user: game.user, settings: game.settings, audio: game.audio, playlists: game.playlists,
    helper: foundry.audio.AudioHelper, notifications: ui.notifications,
  };
  const store = { duckActive: false, duckLevel: 0.4, duckFadeMs: 500, ...values };
  const writes = [];
  const notices = [];
  const music = makeContext();

  game.user = { id: "u1", isGM, active: true };
  game.settings = {
    get: (_scope, key) => store[key],
    set: async (_scope, key, value) => { writes.push([key, value]); store[key] = value; return value; },
  };
  game.audio = { music, environment: null };
  game.playlists = [];
  foundry.audio.AudioHelper = { inputToVolume: curve };
  ui.notifications = { info: (message) => notices.push(message) };

  const playlist = { id: `duck-${t.name}`, name: "duck", sounds: [], getFlag: () => undefined };
  const sound = { context: music, playing: false, destination: undefined };
  const track = { id: "a", name: "a", parent: playlist, sound, getFlag: () => undefined };
  Mixer.route(sound, track);
  const duckNode = sound.destination.outputs[0];

  t.after(() => {
    Mixer.duck.release(GM_DUCK_KEY, { fadeMs: 0 });
    Mixer.forgetPlaylist(playlist.id);
    game.user = previous.user;
    game.settings = previous.settings;
    game.audio = previous.audio;
    game.playlists = previous.playlists;
    foundry.audio.AudioHelper = previous.helper;
    ui.notifications = previous.notifications;
  });
  return { store, writes, notices, music, duckNode };
}

test("Duck settings fall back to their defaults instead of silencing the music", () => {
  assert.deepEqual(normalizeDuckSettings({ level: 0.25, fadeMs: 800 }), { level: 0.25, fadeMs: 800 });
  assert.deepEqual(normalizeDuckSettings({ level: 0, fadeMs: 0 }), { level: 0, fadeMs: 0 }, "an explicit zero is kept");
  assert.deepEqual(normalizeDuckSettings({ level: 7, fadeMs: 99999 }), { level: 1, fadeMs: 10000 });
  assert.deepEqual(normalizeDuckSettings({ level: -1, fadeMs: -5 }), { level: 0, fadeMs: 0 });
  assert.deepEqual(normalizeDuckSettings({ level: null, fadeMs: "x" }), { level: 0.4, fadeMs: 500 });
  assert.deepEqual(normalizeDuckSettings(undefined, { level: 0.6, fadeMs: 100 }), { level: 0.6, fadeMs: 100 });
  assert.deepEqual(normalizeDuckSettings({ level: false, fadeMs: NaN }), { level: 0.4, fadeMs: 500 });
});

test("switching Duck on holds the music at the level's gain and off returns it", (t) => {
  const { store, music, duckNode } = withWorld(t, { values: { duckLevel: 0.25, duckFadeMs: 800 } });

  music.currentTime = 10;
  store.duckActive = true;
  const held = Duck.apply();
  assert.ok(Math.abs(held - curve(0.25)) < 1e-9, "the level goes through Foundry's slider curve");
  assert.deepEqual(Mixer.duck.holds(), [GM_DUCK_KEY]);
  assert.deepEqual(duckNode.gain.events.slice(-3), [["cancel", 10], ["set", 1, 10], ["ramp", curve(0.25), 10.8]]);

  music.currentTime = 20;
  store.duckActive = false;
  assert.equal(Duck.apply(), 1);
  assert.deepEqual(Mixer.duck.holds(), []);
  assert.deepEqual(duckNode.gain.events.slice(-3), [["cancel", 20], ["set", curve(0.25), 20], ["ramp", 1, 20.8]]);
});

test("a client that loads while Duck is on starts ducked without a fade", (t) => {
  const { duckNode, notices } = withWorld(t, { isGM: false, values: { duckActive: true, duckLevel: 0.5 } });

  bootstrapDuck();
  assert.ok(Math.abs(duckNode.gain.value - curve(0.5)) < 1e-9);
  assert.equal(duckNode.gain.events.some(([kind]) => kind === "ramp"), false);
  assert.deepEqual(notices, [], "a player is not told about the GM's switch");
});

test("a GM who loads with Duck left on is told why the music is quiet", (t) => {
  const { notices } = withWorld(t, { values: { duckActive: true } });
  bootstrapDuck();
  assert.equal(notices.length, 1);
  assert.match(notices[0], /ducked/i);
});

test("applying with Duck off leaves other holds and the node alone", (t) => {
  const { duckNode } = withWorld(t);
  t.after(() => Mixer.duck.release("narration", { fadeMs: 0 }));

  Mixer.duck.hold("narration", { level: 0.5, fadeMs: 0 });
  const eventsBefore = duckNode.gain.events.length;
  assert.equal(Duck.apply(), 0.5);
  assert.equal(duckNode.gain.events.length, eventsBefore, "nothing was rescheduled");
  assert.deepEqual(Mixer.duck.holds(), ["narration"]);
});

test("only a GM can switch Duck, and an unchanged state is not written", async (t) => {
  const player = withWorld(t, { isGM: false });
  assert.equal(await Duck.set(true), false);
  assert.equal(await Duck.toggle(), false);
  assert.deepEqual(player.writes, []);
  assert.equal(Duck.control().show, false);

  game.user = { id: "gm", isGM: true, active: true };
  assert.equal(await Duck.set(false), false);
  assert.deepEqual(player.writes, [], "already off");
  assert.equal(await Duck.toggle(), true);
  assert.equal(await Duck.set(true), true);
  assert.deepEqual(player.writes, [["duckActive", true]]);
  assert.deepEqual(
    { show: Duck.control().show, active: Duck.control().active },
    { show: true, active: true }
  );
  assert.equal(await Duck.toggle(), false);
  assert.deepEqual(player.writes, [["duckActive", true], ["duckActive", false]]);
});

test("the Duck settings are world settings and every client follows the hidden switch", (t) => {
  const { store } = withWorld(t);
  const registrations = new Map();
  game.settings.register = (_scope, key, config) => registrations.set(key, config);
  game.settings.registerMenu = () => {};
  registerSettings();

  const active = registrations.get("duckActive");
  assert.deepEqual(
    { scope: active.scope, config: active.config, type: active.type, default: active.default },
    { scope: "world", config: false, type: Boolean, default: false }
  );
  const level = registrations.get("duckLevel");
  assert.deepEqual(
    { scope: level.scope, config: level.config, type: level.type, default: level.default, range: level.range },
    { scope: "world", config: true, type: Number, default: DUCK_DEFAULTS.level, range: { min: 0, max: 1, step: 0.05 } }
  );
  const fade = registrations.get("duckFadeMs");
  assert.deepEqual(
    { scope: fade.scope, config: fade.config, type: fade.type, default: fade.default },
    { scope: "world", config: true, type: Number, default: DUCK_DEFAULTS.fadeMs }
  );

  store.duckActive = true;
  active.onChange(true);
  assert.ok(Math.abs(Mixer.duck.level() - curve(0.4)) < 1e-9);

  store.duckLevel = 0.2;
  level.onChange(0.2);
  assert.ok(Math.abs(Mixer.duck.level() - curve(0.2)) < 1e-9, "a new level reaches music that is already ducked");

  store.duckActive = false;
  active.onChange(false);
  assert.equal(Mixer.duck.level(), 1);
});

test("the Duck key is GM-only, has no default key and toggles the switch", async (t) => {
  const { writes, notices } = withWorld(t);
  const previous = game.keybindings;
  const registered = [];
  game.keybindings = { register: (scope, action, config) => registered.push({ scope, action, config }) };
  t.after(() => { game.keybindings = previous; });

  registerDuckKeybinding();
  assert.equal(registered.length, 1);
  const { scope, action, config } = registered[0];
  assert.equal(scope, "the-sound-of-silence");
  assert.equal(action, "toggleDuck");
  assert.deepEqual(config.editable, []);
  assert.equal(config.restricted, true);

  assert.equal(config.onDown(), true, "the key press is consumed");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(writes, [["duckActive", true]]);
  assert.equal(notices.length, 1);
});

test("the Duck button is in the Currently Playing header for whoever may use it", async () => {
  const template = await readFile(new URL("../templates/currently-playing.hbs", import.meta.url), "utf8");
  const header = template.slice(template.indexOf("<header"), template.indexOf("</header>"));
  assert.match(header, /\{\{#if sosDuck\.show\}\}[\s\S]*data-sos-action="toggleDuck"[\s\S]*\{\{\/if\}\}/);
  assert.match(header, /aria-pressed="\{\{ sosDuck\.active \}\}"/);

  const panel = await readFile(new URL("../scripts/currently-playing.js", import.meta.url), "utf8");
  assert.match(panel, /context\.currentlyPlaying\.sosDuck = Duck\.control\(\)/);
  assert.match(panel, /case "toggleDuck"/);

  const lifecycle = await readFile(new URL("../scripts/bootstrap/lifecycle.js", import.meta.url), "utf8");
  const init = lifecycle.slice(lifecycle.indexOf('Hooks.once("init"'), lifecycle.indexOf('Hooks.once("ready"'));
  assert.match(init, /registerDuckKeybinding\(\)/, "Foundry accepts keybindings only during init");
});

test("Restore Music is reachable between tracks and hides after release", async () => {
  const { syncPlayingVisibility } = await import("../scripts/volume/duck.js");
  const panel = { classList: { toggle(name, value) { panel.empty = value; } } };
  syncPlayingVisibility(panel, false, true);
  assert.equal(panel.hidden, false);
  assert.equal(panel.empty, true);
  syncPlayingVisibility(panel, false, false);
  assert.equal(panel.hidden, true);
  syncPlayingVisibility(panel, true, false);
  assert.equal(panel.hidden, false);
  assert.equal(panel.empty, false);
});

test("Track Volume Display defaults by role at init and refreshes only the playing panel", (t) => {
  withWorld(t);
  const original = { roles: CONST.USER_ROLES, data: game.data, userId: game.userId, playlists: ui.playlists };
  t.after(() => {
    CONST.USER_ROLES = original.roles;
    game.data = original.data;
    game.userId = original.userId;
    ui.playlists = original.playlists;
  });
  CONST.USER_ROLES = { ASSISTANT: 3 };
  game.user = null;
  game.userId = "test";
  const renders = [];
  ui.playlists = { render: options => renders.push(options) };
  const settings = new Map();
  game.settings.register = (_, key, config) => settings.set(key, config);
  game.settings.registerMenu = () => {};
  for (const role of [1, 2, 3, 4]) {
    game.data = { users: [{ _id: "test", role }] };
    registerSettings();
    const setting = settings.get("trackVolumeDisplay");
    assert.equal(setting.scope, "client");
    assert.equal(setting.default, role >= 3 ? "hidden" : "collapsible");
    assert.deepEqual(Object.keys(setting.choices), ["hidden", "collapsible", "always"]);
  }
  settings.get("trackVolumeDisplay").onChange("always");
  assert.deepEqual(renders, [{ parts: ["playing"] }]);
});
