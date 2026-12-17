import test from "node:test";
import assert from "node:assert/strict";

// The Foundry globals are installed by runtime-boundaries.test.js, which
// run-tests.js imports first.
const { clampUnit, rampValueAt, resolveDuckLevel } = await import("../scripts/core-helpers.js");
const { Mixer } = await import("../scripts/volume/mixer.js");

function makeParam(value = 1) {
  return {
    value,
    events: [],
    cancelScheduledValues(time) { this.events.push(["cancel", time]); },
    setValueAtTime(next, time) { this.value = next; this.events.push(["set", next, time]); },
    linearRampToValueAtTime(next, time) { this.value = next; this.events.push(["ramp", next, time]); },
  };
}

function makeNode(context, label) {
  return {
    label,
    context,
    gain: makeParam(1),
    outputs: [],
    connect(target) { this.outputs.push(target); },
    disconnect(target) {
      if (target === undefined) { this.outputs.length = 0; return; }
      const index = this.outputs.indexOf(target);
      if (index < 0) throw new Error("not connected");
      this.outputs.splice(index, 1);
    },
  };
}

function makeContext() {
  const context = { currentTime: 0, destination: { label: "speakers" } };
  context.createGain = () => makeNode(context, "stage");
  context.gainNode = makeNode(context, "channel");
  return context;
}

function makePlaylist(id, flags = {}) {
  return { id, name: id, sounds: [], getFlag: (_scope, key) => flags[key] };
}

function makeTrack(id, parent, { flags = {}, playing = false, context } = {}) {
  const sound = { id, context, playing, destination: undefined, gainNode: undefined };
  const document = { id, name: id, parent, sound, getFlag: (_scope, key) => flags[key] };
  parent.sounds.push(document);
  return document;
}

/** Install a music context and a slider curve like Foundry's for one test. */
function withAudio(t, { environment = null } = {}) {
  const previous = { audio: game.audio, playlists: game.playlists, helper: foundry.audio.AudioHelper };
  const music = makeContext();
  game.audio = { music, environment };
  game.playlists = [];
  foundry.audio.AudioHelper = { inputToVolume: (value) => Math.pow(value, 1.5) };
  t.after(() => {
    game.audio = previous.audio;
    game.playlists = previous.playlists;
    foundry.audio.AudioHelper = previous.helper;
  });
  return music;
}

test("duck holds resolve to the lowest held level", () => {
  assert.equal(resolveDuckLevel([]), 1);
  assert.equal(resolveDuckLevel([0.5, 0.2, 0.9]), 0.2);
  assert.equal(resolveDuckLevel([-1, "x"]), 0);
  assert.equal(clampUnit(2), 1);
  assert.equal(clampUnit("x", 0.4), 0.4);
});

test("an interrupted ramp reports where it is, not where it was going", () => {
  const ramp = { from: 1, to: 0, startTime: 10, endTime: 12 };
  assert.equal(rampValueAt(ramp, 9), 1);
  assert.equal(rampValueAt(ramp, 11), 0.5);
  assert.equal(rampValueAt(ramp, 13), 0);
  assert.equal(rampValueAt({ from: 0.3, to: 0.3, startTime: 0, endTime: 0 }, 5), 0.3);
  assert.equal(rampValueAt(null, 0), 1);
});

test("a playlist sound is routed through its master node and the channel duck node", (t) => {
  const music = withAudio(t);
  const playlist = makePlaylist("mixer-route");
  const first = makeTrack("a", playlist, { context: music });
  const second = makeTrack("b", playlist, { context: music });
  const other = makeTrack("c", makePlaylist("mixer-route-other"), { context: music });

  assert.equal(Mixer.isRouted(first.sound), false);
  assert.equal(Mixer.route(first.sound, first), true);
  assert.equal(Mixer.route(second.sound, second), true);
  assert.equal(Mixer.route(other.sound, other), true);

  const master = first.sound.destination;
  assert.equal(Mixer.isRouted(first.sound), true);
  assert.equal(second.sound.destination, master, "tracks of one playlist share its master");
  assert.notEqual(other.sound.destination, master, "another playlist has its own master");

  const duck = master.outputs[0];
  assert.equal(other.sound.destination.outputs[0], duck, "playlists on one channel share its duck node");
  assert.deepEqual(duck.outputs, [music.gainNode], "the duck node feeds Foundry's channel gain");
  assert.equal(master.gain.value, 1);
});

test("a track that ignores Playlist Volume joins after the master", (t) => {
  const music = withAudio(t);
  const playlist = makePlaylist("mixer-bypass", { playlistVolume: 0.5 });
  const normal = makeTrack("a", playlist, { context: music });
  const direct = makeTrack("b", playlist, { context: music, flags: { allowVolumeOverride: true } });

  Mixer.route(normal.sound, normal);
  Mixer.route(direct.sound, direct);

  assert.equal(direct.sound.destination, normal.sound.destination.outputs[0]);
  assert.ok(Math.abs(normal.sound.destination.gain.value - Math.pow(0.5, 1.5)) < 1e-9);
});

test("a sound without a playlist or audio context is left alone", (t) => {
  const music = withAudio(t);
  const orphan = { id: "x", name: "x", parent: null, getFlag: () => undefined };
  assert.equal(Mixer.route({ context: music }, orphan), false);
  assert.equal(Mixer.route({ context: null }, makeTrack("a", makePlaylist("mixer-none"), {})), false);
});

test("live media is moved without rebuilding its pipeline", (t) => {
  const music = withAudio(t);
  const playlist = makePlaylist("mixer-live");
  const track = makeTrack("a", playlist, { context: music, playing: true });
  const gainNode = makeNode(music, "sound");
  gainNode.connect(music.gainNode);
  let rebuilt = 0;
  Object.assign(track.sound, {
    destination: music.gainNode,
    gainNode,
    applyEffects() { rebuilt += 1; },
  });
  game.playlists = [playlist];

  assert.equal(Mixer.sweep("test"), 1);
  assert.equal(Mixer.isRouted(track.sound), true);
  assert.deepEqual(gainNode.outputs, [track.sound.destination], "connected to the master only");
  assert.equal(rebuilt, 0, "applyEffects would cancel the sound's scheduled events");
  assert.equal(Mixer.sweep("test"), 0, "a second sweep finds nothing to move");
});

test("the sweep ignores media that is not playing", (t) => {
  const music = withAudio(t);
  const playlist = makePlaylist("mixer-idle");
  const track = makeTrack("a", playlist, { context: music, playing: false });
  game.playlists = [playlist];
  assert.equal(Mixer.sweep("test"), 0);
  assert.equal(track.sound.destination, undefined);
});

test("Playlist Volume ramps the master node and restarts from the live level", (t) => {
  const music = withAudio(t);
  const track = makeTrack("a", makePlaylist("mixer-volume"), { context: music });
  Mixer.route(track.sound, track);
  const master = track.sound.destination;

  music.currentTime = 10;
  Mixer.applyPlaylistVolume({ id: "mixer-volume" }, { gain: 0, rampMs: 1000 });
  assert.deepEqual(master.gain.events.slice(-3), [["cancel", 10], ["set", 1, 10], ["ramp", 0, 11]]);

  music.currentTime = 10.5;
  Mixer.applyPlaylistVolume({ id: "mixer-volume" }, { gain: 1, rampMs: 200 });
  assert.deepEqual(master.gain.events.slice(-3), [["cancel", 10.5], ["set", 0.5, 10.5], ["ramp", 1, 10.7]]);

  const saved = makePlaylist("mixer-volume", { playlistVolume: 0.25 });
  music.currentTime = 20;
  Mixer.applyPlaylistVolume(saved, { rampMs: 0 });
  assert.ok(Math.abs(master.gain.value - Math.pow(0.25, 1.5)) < 1e-9, "the saved slider position goes through Foundry's curve");

  const legacy = makePlaylist("mixer-volume", { playlistVolume: 0.25, volumeNormalizationEnabled: true });
  Mixer.applyPlaylistVolume(legacy, { rampMs: 0 });
  assert.equal(master.gain.value, 1, "a playlist still on normalization keeps its master at 1");
});

test("duck holds ramp only the music channel and release in order", (t) => {
  const environment = makeContext();
  const music = withAudio(t, { environment });
  const musicTrack = makeTrack("a", makePlaylist("mixer-duck-music"), { context: music });
  const ambienceTrack = makeTrack("b", makePlaylist("mixer-duck-ambience"), { context: environment });
  Mixer.route(musicTrack.sound, musicTrack);
  Mixer.route(ambienceTrack.sound, ambienceTrack);
  const musicDuck = musicTrack.sound.destination.outputs[0];
  const ambienceDuck = ambienceTrack.sound.destination.outputs[0];
  t.after(() => { Mixer.duck.release("narration", { fadeMs: 0 }); Mixer.duck.release("stinger", { fadeMs: 0 }); });

  assert.equal(Mixer.duck.hold("narration", { level: 0.4, fadeMs: 0 }), 0.4);
  assert.equal(musicDuck.gain.value, 0.4);
  assert.equal(ambienceDuck.gain.value, 1, "the environment channel is not ducked");

  assert.equal(Mixer.duck.hold("stinger", { level: 0.1, fadeMs: 0 }), 0.1);
  assert.equal(musicDuck.gain.value, 0.1, "the lowest hold applies");
  assert.deepEqual(Mixer.duck.holds(), ["narration", "stinger"]);

  assert.equal(Mixer.duck.release("stinger", { fadeMs: 0 }), 0.4);
  assert.equal(Mixer.duck.release("narration", { fadeMs: 0 }), 1);
  assert.equal(musicDuck.gain.value, 1);
  assert.equal(Mixer.duck.level(), 1);
});

test("the mixer snapshot is JSON-safe and forgets deleted playlists", (t) => {
  const music = withAudio(t);
  const track = makeTrack("a", makePlaylist("mixer-describe"), { context: music });
  Mixer.route(track.sound, track);
  const master = track.sound.destination;

  const snapshot = JSON.parse(JSON.stringify(Mixer.describe()));
  const entry = snapshot.playlists.find((row) => row.playlistId === "mixer-describe");
  assert.deepEqual(entry, { playlistId: "mixer-describe", channel: "music", gain: 1, target: 1 });
  assert.ok(snapshot.channels.some((row) => row.channel === "music" && row.ducked === true));

  Mixer.forgetPlaylist("mixer-describe");
  assert.deepEqual(master.outputs, [], "the master node is disconnected");
  assert.equal(Mixer.describe().playlists.some((row) => row.playlistId === "mixer-describe"), false);
});
