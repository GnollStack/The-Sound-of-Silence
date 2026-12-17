import test from "node:test";
import assert from "node:assert/strict";

const { planVolumeMigration } = await import("../scripts/core-helpers.js");

const toGain = (position) => Math.pow(position, 1.5);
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
