import test from "node:test";
import assert from "node:assert/strict";

const { planVolumeMigration } = await import("../scripts/core-helpers.js");

// The Foundry globals are installed by runtime-boundaries.test.js, which
// run-tests.js imports first.
const { applyNewTrackVolume, migratePlaylistVolume } = await import("../scripts/volume/volume-migration.js");

const toGain = (position) => Math.pow(position, 1.5);

/** Run a test as the only connected full GM (the playback controller) or as a player. */
function asUser(t, { isGM = true, settings = {} } = {}) {
  const previous = { user: game.user, users: game.users, settings: game.settings, helper: foundry.audio.AudioHelper };
  const user = { id: "migration-user", name: "Migration User", isGM, active: true, role: isGM ? 4 : 1 };
  game.user = user;
  game.users = Object.assign([user], { get: (id) => (id === user.id ? user : undefined) });
  game.settings = { get: (_module, key) => settings[key] };
  foundry.audio.AudioHelper = { inputToVolume: toGain };
  t.after(() => {
    game.user = previous.user;
    game.users = previous.users;
    game.settings = previous.settings;
    foundry.audio.AudioHelper = previous.helper;
  });
}

function makeLegacyPlaylist(id, { playing = false, flags = { volumeNormalizationEnabled: true, normalizedVolume: 0.4 } } = {}) {
  const updates = [];
  const playlist = {
    id,
    name: id,
    isOwner: true,
    playing,
    updates,
    getFlag: (_scope, key) => flags[key],
    async update(data) { updates.push(data); return this; },
  };
  const track = (trackId, volume, trackFlags = {}) => ({
    id: trackId, volume, playing: false, parent: playlist, getFlag: (_scope, key) => trackFlags[key],
  });
  playlist.sounds = [track("a", 0.25), track("b", 0.9, { allowVolumeOverride: true })];
  return playlist;
}
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test("a playlist without normalization needs no conversion", () => {
  assert.equal(planVolumeMigration({ enabled: false, normalizedVolume: 0.4, sounds: [{ id: "a", volume: 0.3 }], toGain }), null);
  assert.equal(planVolumeMigration({ enabled: undefined, sounds: [], toGain }), null);
  assert.equal(planVolumeMigration(), null);
});

test("the level moves into Playlist Volume and normalized tracks go to full", () => {
  const plan = planVolumeMigration({
    enabled: true,
    normalizedVolume: 0.4,
    sounds: [
      { id: "written", volume: toGain(0.4), normalizedVolumeOverride: null },
      { id: "added-later", volume: 0.5 },
    ],
    toGain,
  });

  assert.equal(plan.playlistVolume, 0.4, "the slider keeps its position");
  assert.equal(plan.newTrackVolume, 1, "new tracks join at full, like the converted ones");
  assert.deepEqual(plan.sounds, [{ id: "written", volume: 1 }, { id: "added-later", volume: 1 }]);
  // Before: every track played at toGain(0.4). After: 1 x toGain(0.4).
  for (const sound of plan.sounds) close(sound.volume * toGain(plan.playlistVolume), toGain(0.4));
});

test("a track with a live temporary level keeps what was heard", () => {
  const plan = planVolumeMigration({
    enabled: true,
    normalizedVolume: 0.8,
    sounds: [
      { id: "quieter", volume: 0.2, normalizedVolumeOverride: 0.8 },
      { id: "louder", volume: 0.9, normalizedVolumeOverride: 0.8 },
      { id: "stale", volume: 0.2, normalizedVolumeOverride: 0.3 },
    ],
    toGain,
  });
  const byId = Object.fromEntries(plan.sounds.map((sound) => [sound.id, sound.volume]));

  close(byId.quieter * toGain(0.8), 0.2);
  assert.equal(byId.louder, 1, "a level above the playlist's cannot be kept by a master that only cuts");
  assert.equal(byId.stale, 1, "a snapshot from an older playlist level no longer applied");
});

test("tracks that ignore the playlist level and silence gaps are left alone", () => {
  const plan = planVolumeMigration({
    enabled: true,
    normalizedVolume: 0.5,
    sounds: [
      { id: "override", volume: 0.9, allowVolumeOverride: true },
      { id: "gap", volume: 0.5, isSilenceGap: true },
      { volume: 0.5 },
      { id: "normal", volume: 0.1 },
    ],
    toGain,
  });
  assert.deepEqual(plan.sounds, [{ id: "normal", volume: 1 }]);
});

test("a playlist level of zero converts without dividing by zero", () => {
  const plan = planVolumeMigration({
    enabled: true,
    normalizedVolume: 0,
    sounds: [{ id: "a", volume: 0.4, normalizedVolumeOverride: 0 }],
    toGain,
  });
  assert.equal(plan.playlistVolume, 0);
  assert.deepEqual(plan.sounds, [{ id: "a", volume: 1 }]);
});

test("the controller converts a silent playlist in one update", async (t) => {
  asUser(t);
  const playlist = makeLegacyPlaylist("migrate-silent");

  assert.equal(await migratePlaylistVolume(playlist, "test"), true);
  assert.equal(playlist.updates.length, 1, "flags and track volumes change together");
  const [update] = playlist.updates;
  assert.deepEqual(update.flags["the-sound-of-silence"], {
    volumeNormalizationEnabled: false,
    playlistVolume: 0.4,
    newTrackVolume: 1,
  });
  assert.deepEqual(update.sounds, [
    { _id: "a", volume: 1, flags: { "the-sound-of-silence": { normalizedVolumeOverride: null } } },
  ]);
});

test("a playing playlist, a player and a compendium playlist are left alone", async (t) => {
  asUser(t);
  const playing = makeLegacyPlaylist("migrate-playing", { playing: true });
  assert.equal(await migratePlaylistVolume(playing, "test"), false);

  const trackPlaying = makeLegacyPlaylist("migrate-track-playing");
  trackPlaying.sounds[0].playing = true;
  assert.equal(await migratePlaylistVolume(trackPlaying, "test"), false);

  const packed = Object.assign(makeLegacyPlaylist("migrate-pack"), { pack: "world.music" });
  assert.equal(await migratePlaylistVolume(packed, "test"), false);

  const current = makeLegacyPlaylist("migrate-current", { flags: { playlistVolume: 0.3 } });
  assert.equal(await migratePlaylistVolume(current, "test"), false);

  game.user.isGM = false;
  const asPlayer = makeLegacyPlaylist("migrate-as-player");
  assert.equal(await migratePlaylistVolume(asPlayer, "test"), false);

  for (const playlist of [playing, trackPlaying, packed, current, asPlayer]) assert.deepEqual(playlist.updates, []);
});

test("a new track takes the playlist's starting volume, then the world setting", (t) => {
  asUser(t, { settings: { newTracksAtFullVolume: false } });
  const make = (playlistFlags) => {
    const writes = [];
    return {
      writes,
      parent: { id: `new-track-${Math.random()}`, getFlag: (_scope, key) => playlistFlags[key] },
      updateSource(data) { writes.push(data); },
    };
  };

  const fromPlaylist = make({ newTrackVolume: 1 });
  applyNewTrackVolume(fromPlaylist, { path: "a.ogg", name: "A" });
  assert.deepEqual(fromPlaylist.writes, [{ volume: 1 }]);

  const explicit = make({ newTrackVolume: 1 });
  applyNewTrackVolume(explicit, { path: "a.ogg", volume: 0.3 });
  assert.deepEqual(explicit.writes, [], "a volume in the creation data wins");

  const gap = make({ newTrackVolume: 1 });
  applyNewTrackVolume(gap, { flags: { "the-sound-of-silence": { isSilenceGap: true } } });
  assert.deepEqual(gap.writes, [], "silence gap documents are not tracks");

  const foundryDefault = make({});
  applyNewTrackVolume(foundryDefault, { path: "a.ogg" });
  assert.deepEqual(foundryDefault.writes, [], "nothing set: Foundry's default stands");

  game.settings = { get: (_module, key) => key === "newTracksAtFullVolume" };
  const fromWorld = make({});
  applyNewTrackVolume(fromWorld, { path: "a.ogg" });
  assert.deepEqual(fromWorld.writes, [{ volume: 1 }]);

  const quarter = make({ newTrackVolume: 0.25 });
  applyNewTrackVolume(quarter, { path: "a.ogg" });
  close(quarter.writes[0].volume, toGain(0.25));
});
