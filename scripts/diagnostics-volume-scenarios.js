/**
 * @file diagnostics-volume-scenarios.js
 * @description Automation scenarios for Playlist Volume, Duck and the
 * conversion from volume normalization. They run inside the mutating playback
 * automation in diagnostics-playback-automation.js, which owns the gates, the
 * fixtures and their cleanup, and passes its helpers in as `tools`.
 */
import { requireNamedPlaylistSounds } from "./diagnostics-fixture-selection.js";
import { collectUntilSyncState } from "./diagnostics-sync-validation.js";
import { Flags } from "./flag-service.js";
import { State } from "./state-manager.js";
import { MODULE_ID, PlaylistActionAuthority } from "./utils.js";
import { Mixer } from "./volume/mixer.js";

export const VOLUME_PLAYBACK_SCENARIOS = Object.freeze(["volume", "duck", "volumeMigration"]);
export const VOLUME_SYNC_SCENARIOS = Object.freeze(["volumeReplication"]);

const GAIN_TOLERANCE = 0.01;
const DUCK_SETTINGS = ["duckActive", "duckLevel", "duckFadeMs"];

const toGain = (position) => foundry.audio.AudioHelper.inputToVolume(position);
const toPosition = (gain) => foundry.audio.AudioHelper.volumeToInput(gain);
const soundGain = (sound) => Number(sound?.gain?.value);
const localMaster = (playlist) =>
  Mixer.describe().playlists.find((row) => row.playlistId === playlist.id && row.channel === "music") ?? null;
const localDuckGain = () => Mixer.describe().channels.find((row) => row.channel === "music")?.gain ?? null;
const duckButton = () => globalThis.document?.querySelector?.('.currently-playing [data-sos-action="toggleDuck"]') ?? null;

/** Save the three Duck settings and return a function that puts them back. */
function captureDuckSettings(api, tools) {
  const original = Object.fromEntries(DUCK_SETTINGS.map((key) => [key, tools.getGameSetting(key)]));
  return async () => {
    api.duck.release("automation", { fadeMs: 0 });
    await tools.setGameSetting("duckLevel", original.duckLevel);
    await tools.setGameSetting("duckFadeMs", original.duckFadeMs);
    if (tools.getGameSetting("duckActive") !== original.duckActive) {
      await tools.setGameSetting("duckActive", original.duckActive);
    }
  };
}

/**
 * @param {string} scenario One of VOLUME_PLAYBACK_SCENARIOS.
 * @param {object} context
 * @param {object} context.api The module API.
 * @param {string} context.runId
 * @param {object[]} context.tests Results are appended here.
 * @param {object} context.tools Helpers of the playback automation.
 * @param {Function[]} context.cleanups Synchronous cleanups the caller runs afterwards.
 * @param {(playlist: Playlist) => void} context.onPlaylist Called as soon as the fixture exists.
 */
export async function runVolumePlaybackScenario(scenario, context) {
  if (scenario === "volume") return runVolume(context);
  if (scenario === "duck") return runDuck(context);
  if (scenario === "volumeMigration") return runVolumeMigration(context);
  throw new Error(`Unsupported volume scenario "${scenario}".`);
}

async function runVolume({ api, runId, tests, tools, cleanups, onPlaylist }) {
  const scenario = "volume";
  const { record, approximately, waitForCondition } = tools;
  const playlist = await tools.createFixturePlaylist(runId, scenario, {
    mode: tools.playlistMode("SIMULTANEOUS", 2),
    fade: 1,
    sounds: [
      tools.fixtureSound("Volume Track", { runId, scenario, repeat: true, frequency: 330 }),
      tools.fixtureSound("Volume Direct", {
        runId, scenario, repeat: true, frequency: 440, flags: { allowVolumeOverride: true },
      }),
    ],
  });
  onPlaylist(playlist);
  const [track, direct] = requireNamedPlaylistSounds(playlist, ["Volume Track", "Volume Direct"]);
  const startVolume = track.volume;

  const events = [];
  const hook = api.on("volumeChanged", (event) => {
    if (event?.playlist?.id === playlist.id) events.push(event);
  });
  cleanups.push(() => api.off(hook));
  const masterAt = (gain) => waitForCondition(
    () => approximately(localMaster(playlist)?.gain, gain, GAIN_TOLERANCE),
    { timeoutMs: 1500, intervalMs: 20 }
  );

  await playlist.playAll();
  const bothLive = await waitForCondition(
    () => track.sound?.playing === true && direct.sound?.playing === true,
    { timeoutMs: 2500 }
  );
  record(tests, "both volume fixture tracks start live media", () => bothLive && tools.isAudioReady());
  record(tests, "playing tracks are routed through the mixer", () =>
    Mixer.isRouted(track.sound) && Mixer.isRouted(direct.sound)
  );
  record(tests, "api.volume reads slider positions", () =>
    approximately(api.volume.getTrack(track), toPosition(startVolume)) && api.volume.getPlaylist(playlist) === 1
  );

  await api.volume.setPlaylist(playlist, 0.5);
  const lowered = await masterAt(toGain(0.5));
  record(tests, "Playlist Volume ramps the master node to the slider's gain", () =>
    lowered && playlist.getFlag(MODULE_ID, "playlistVolume") === 0.5
  );
  record(tests, "Playlist Volume leaves each track's own gain and saved volume alone", () =>
    track.volume === startVolume &&
    approximately(soundGain(track.sound), startVolume, GAIN_TOLERANCE) &&
    approximately(soundGain(direct.sound), direct.volume, GAIN_TOLERANCE)
  );
  record(tests, "a track that ignores Playlist Volume joins after the master", () =>
    direct.sound.destination !== track.sound.destination && api.volume.describe(direct).playlist === 1
  );

  const savedPosition = await api.volume.setTrack(track, 0.8);
  // Foundry ramps a saved track volume over 500 ms; SoS no longer cuts that short.
  const trackSettled = await waitForCondition(
    () => approximately(soundGain(track.sound), track.volume, GAIN_TOLERANCE),
    { timeoutMs: 2000, intervalMs: 25 }
  );
  record(tests, "a track volume is saved as gain and reaches the sound's own gain", () =>
    trackSettled &&
    approximately(track.volume, toGain(0.8), GAIN_TOLERANCE) &&
    approximately(savedPosition, toPosition(track.volume))
  );

  const stages = api.volume.describe(track);
  record(tests, "describe() reports each stage and their product", () =>
    approximately(stages.track, track.volume) &&
    approximately(stages.playlist, toGain(0.5)) &&
    stages.duck === Mixer.duck.levelFor("music") &&
    approximately(stages.gain, stages.track * stages.playlist * stages.duck * stages.channel, 1e-9)
  );

  let refusal = null;
  try {
    await api.volume.setPlaylist(playlist, 2);
  } catch (err) {
    refusal = err;
  }
  record(tests, "a level outside 0-1 is refused and nothing is written", () =>
    refusal instanceof RangeError && playlist.getFlag(MODULE_ID, "playlistVolume") === 0.5
  );
  record(tests, "volumeChanged reports the playlist change and the track change", () =>
    events.some((event) => event.type === "playlist" && event.position === 0.5 &&
      approximately(event.gain, toGain(0.5))) &&
    events.some((event) => event.type === "track" && event.sound?.id === track.id &&
      approximately(event.gain, track.volume))
  );

  // Before the mixer, a volume change waited for a running fade to finish.
  api.fade(track.sound, 0.05, 1500);
  await api.volume.setPlaylist(playlist, 0.3);
  const movedDuringFade = await waitForCondition(
    () => approximately(localMaster(playlist)?.gain, toGain(0.3), GAIN_TOLERANCE) && State.isSoundFading(track.sound),
    { timeoutMs: 800, intervalMs: 20 }
  );
  record(tests, "Playlist Volume applies while a fade is running", () => movedDuringFade);

  await api.volume.setPlaylist(playlist, 1);
  const restored = await masterAt(1);
  record(tests, "Playlist Volume returns the master node to full", () => restored);
  return playlist;
}

async function runDuck({ api, runId, tests, tools, cleanups, onPlaylist }) {
  const scenario = "duck";
  const { record, approximately, waitForCondition } = tools;
  const playlist = await tools.createFixturePlaylist(runId, scenario, {
    mode: tools.playlistMode("SEQUENTIAL", 0),
    fade: 1,
    sounds: [tools.fixtureSound("Duck Track", { runId, scenario, repeat: true, frequency: 330 })],
  });
  onPlaylist(playlist);
  const [track] = requireNamedPlaylistSounds(playlist, ["Duck Track"]);

  const events = [];
  const hook = api.on("duckChanged", (event) => events.push(event));
  cleanups.push(() => api.off(hook));
  const duckAt = (gain) => waitForCondition(
    () => approximately(localDuckGain(), gain, GAIN_TOLERANCE),
    { timeoutMs: 1500, intervalMs: 20 }
  );
  const buttonShows = (active) => waitForCondition(() => {
    const button = duckButton();
    return !!button && button.getAttribute("aria-pressed") === String(active) &&
      button.classList.contains("active") === active;
  }, { timeoutMs: 1000, intervalMs: 25 });

  const restoreDuckSettings = captureDuckSettings(api, tools);
  try {
    if (api.duck.isActive()) await api.duck.set(false);
    await tools.setGameSetting("duckFadeMs", 100);
    await tools.setGameSetting("duckLevel", 0.5);

    await playlist.playSound(track);
    const started = await tools.waitForPlayingSound(playlist, { soundId: track.id, requireMedia: true });
    record(tests, "duck fixture starts live media", () => !!started && tools.isAudioReady());
    record(tests, "the music channel starts unducked", () =>
      approximately(localDuckGain(), 1, GAIN_TOLERANCE) && api.duck.isActive() === false
    );
    events.length = 0;

    await api.duck.set(true);
    const ducked = await duckAt(toGain(0.5));
    record(tests, "Duck holds the music channel at the Duck level", () =>
      ducked && api.duck.isActive() === true && api.duck.state().holds.includes("gm")
    );
    record(tests, "Duck leaves the track's gain and the playlist master alone", () =>
      approximately(soundGain(track.sound), track.volume, GAIN_TOLERANCE) &&
      approximately(localMaster(playlist)?.gain, 1, GAIN_TOLERANCE)
    );
    const shownOn = await buttonShows(true);
    record(tests, "the Duck button shows that Duck is on", () => shownOn);

    await tools.setGameSetting("duckLevel", 0.25);
    const deeper = await duckAt(toGain(0.25));
    record(tests, "a new Duck level reaches music that is already ducked", () => deeper);

    const held = api.duck.hold("automation", { level: 0.1, fadeMs: 50 });
    const lowest = await duckAt(toGain(0.1));
    record(tests, "a named hold below the GM's level wins", () => lowest && held.holds.length === 2);
    api.duck.release("automation", { fadeMs: 50 });
    const backToSwitch = await duckAt(toGain(0.25));
    record(tests, "releasing the named hold returns to the GM's level", () => backToSwitch);

    await api.duck.set(false);
    const restored = await duckAt(1);
    record(tests, "switching Duck off returns the music channel to full", () =>
      restored && api.duck.isActive() === false && api.duck.state().holds.length === 0
    );
    const shownOff = await buttonShows(false);
    record(tests, "the Duck button shows that Duck is off", () => shownOff);
    record(tests, "duckChanged reports every change in order", () =>
      events.length === 5 &&
      events[0].ducked === true && approximately(events[0].level, toGain(0.5)) &&
      approximately(events[2].level, toGain(0.1)) &&
      events[4].ducked === false && events[4].level === 1 && events[4].holds.length === 0
    );
  } finally {
    await restoreDuckSettings();
  }
  return playlist;
}

async function runVolumeMigration({ api, runId, tests, tools, onPlaylist }) {
  const scenario = "volumeMigration";
  const { record, approximately, waitForCondition } = tools;
  const position = 0.4;
  const playlist = await tools.createFixturePlaylist(runId, scenario, {
    mode: tools.playlistMode("SEQUENTIAL", 0),
    fade: 1,
    sounds: [
      // What normalization left behind: its level written into the track.
      tools.fixtureSound("Migration Forced", { runId, scenario, repeat: true, volume: toGain(position) }),
      // A track the GM moved by hand under normalization.
      tools.fixtureSound("Migration Own Level", {
        runId, scenario, volume: 0.2, flags: { normalizedVolumeOverride: position },
      }),
      tools.fixtureSound("Migration Direct", {
        runId, scenario, volume: 0.9, flags: { allowVolumeOverride: true },
      }),
    ],
  });
  onPlaylist(playlist);
  const [forced, own, direct] = requireNamedPlaylistSounds(
    playlist,
    ["Migration Forced", "Migration Own Level", "Migration Direct"]
  );

  record(tests, "this client is the playback controller, which converts playlists", () =>
    PlaylistActionAuthority.isAuthorizedGM()
  );

  // Normalization is written while the playlist plays, the state a world is in
  // when it loads this version mid-session.
  await playlist.playSound(forced);
  await tools.waitForPlayingSound(playlist, { soundId: forced.id });
  await playlist.update({
    flags: { [MODULE_ID]: { volumeNormalizationEnabled: true, normalizedVolume: position } },
  });
  await tools.wait(400);
  const before = {
    forced: Flags.resolveTargetVolume(forced),
    own: Flags.resolveTargetVolume(own),
    direct: direct.volume,
  };
  record(tests, "a playing playlist is not converted", () =>
    Flags.isLegacyNormalized(playlist) && playlist.getFlag(MODULE_ID, "playlistVolume") === undefined
  );
  record(tests, "an unconverted playlist forces its old level and keeps the master at full", () =>
    approximately(before.forced, toGain(position), 1e-6) &&
    approximately(before.own, 0.2) &&
    Flags.getPlaylistVolumeGain(playlist) === 1 &&
    api.volume.getPlaylist(playlist) === position
  );
  let refusal = null;
  try {
    await api.volume.setPlaylist(playlist, 0.9);
  } catch (err) {
    refusal = err;
  }
  record(tests, "the volume API refuses an unconverted playlist", () =>
    refusal instanceof Error && Flags.isLegacyNormalized(playlist)
  );

  await playlist.stopAll();
  const converted = await waitForCondition(
    () => !Flags.isLegacyNormalized(playlist) && forced.volume === 1,
    { timeoutMs: 3000 }
  );
  record(tests, "the playlist converts itself when it stops", () => converted);
  record(tests, "the level moves into Playlist Volume and new tracks start at full", () =>
    playlist.getFlag(MODULE_ID, "playlistVolume") === position &&
    playlist.getFlag(MODULE_ID, "volumeNormalizationEnabled") === false &&
    playlist.getFlag(MODULE_ID, "newTrackVolume") === 1
  );
  const master = Flags.getPlaylistVolumeGain(playlist);
  record(tests, "a forced track goes to full and plays at the level it had", () =>
    forced.volume === 1 && approximately(forced.volume * master, before.forced, 1e-6)
  );
  // Foundry stores a track's gain in steps of 0.01, hence the wider tolerance.
  record(tests, "a track with its own level keeps it and loses its snapshot", () =>
    approximately(own.volume * master, before.own, 0.005) &&
    (own.getFlag(MODULE_ID, "normalizedVolumeOverride") ?? null) === null
  );
  record(tests, "a track that ignores Playlist Volume is untouched", () =>
    direct.volume === before.direct && direct.getFlag(MODULE_ID, "allowVolumeOverride") === true
  );

  const addition = tools.fixtureSound("Migration New Track", { runId, scenario, frequency: 660 });
  delete addition.volume;
  const [added] = await playlist.createEmbeddedDocuments("PlaylistSound", [addition]);
  record(tests, "a track added after conversion starts at full volume", () => added?.volume === 1);
  return playlist;
}

/**
 * @param {string} scenario One of VOLUME_SYNC_SCENARIOS.
 * @param {object} context
 * @param {Function} context.collectDiagnostics Collects every client's diagnostics.
 * @param {number} context.timeoutMs
 */
export async function runVolumeSyncScenario(scenario, context) {
  if (scenario === "volumeReplication") return runVolumeReplication(context);
  throw new Error(`Unsupported volume sync scenario "${scenario}".`);
}

async function runVolumeReplication({ api, runId, tests, tools, collectDiagnostics, timeoutMs, onPlaylist }) {
  const scenario = "volumeReplication";
  const { record, approximately } = tools;
  const playlist = await tools.createFixturePlaylist(runId, scenario, {
    mode: tools.playlistMode("SEQUENTIAL", 0),
    fade: 1,
    sounds: [tools.fixtureSound("Sync Volume Track", { runId, scenario, repeat: true, frequency: 330 })],
  });
  onPlaylist(playlist);
  const [track] = requireNamedPlaylistSounds(playlist, ["Sync Volume Track"]);

  const collect = () => collectDiagnostics({ timeoutMs, playlistIds: [playlist.id] });
  const live = (client) => tools.getLiveSoundsForPlaylist(client, playlist.id)
    .find((sound) => sound.soundId === track.id) ?? null;
  const master = (client) => (client.mixer?.playlists ?? [])
    .find((row) => row.playlistId === playlist.id && row.channel === "music") ?? null;
  const duck = (client) => (client.mixer?.channels ?? []).find((row) => row.channel === "music") ?? null;
  const near = (actual, expected) => approximately(actual, expected, GAIN_TOLERANCE);

  /** Wait until every client with audio matches, then record one result per client. */
  const expectOnEveryClient = async (label, matches, { waitMs = 2500 } = {}) => {
    const ready = (client) => tools.getClientAudioReadiness(client).ready;
    const collection = await collectUntilSyncState(
      collect,
      (result) => result.clients.every((client) => !ready(client) || matches(client)),
      { timeoutMs: waitMs }
    );
    for (const client of collection.clients) {
      const name = client.client?.userName ?? "Client";
      const readiness = tools.getClientAudioReadiness(client);
      if (!readiness.ready) {
        tools.recordInconclusive(tests, `${name} ${label} inconclusive`, readiness.reason);
        continue;
      }
      tests.push({
        name: `${name} ${label}`,
        pass: matches(client) === true,
        trackGain: live(client)?.gainValue ?? null,
        routed: live(client)?.routed ?? null,
        master: master(client)?.gain ?? null,
        duck: duck(client)?.gain ?? null,
        duckHolds: client.mixer?.duckHolds ?? null,
      });
    }
  };

  const restoreDuckSettings = captureDuckSettings(api, tools);
  try {
    if (api.duck.isActive()) await api.duck.set(false);
    await tools.setGameSetting("duckFadeMs", 100);
    await tools.setGameSetting("duckLevel", 0.5);

    await playlist.playSound(track);
    const started = await tools.waitForPlayingSound(playlist, { soundId: track.id, requireMedia: true });
    record(tests, "GM volume fixture starts live media", () => !!started);
    await expectOnEveryClient("plays the track through the mixer at full Playlist Volume", (client) =>
      live(client)?.routed === true && near(live(client)?.gainValue, track.volume) && near(master(client)?.gain, 1)
    );

    await api.volume.setPlaylist(playlist, 0.5);
    await expectOnEveryClient("master node follows Playlist Volume", (client) =>
      near(master(client)?.gain, toGain(0.5)) && near(live(client)?.gainValue, track.volume)
    );

    await api.volume.setTrack(track, 0.8);
    await expectOnEveryClient("track gain follows the saved track volume", (client) =>
      near(live(client)?.gainValue, track.volume) && near(master(client)?.gain, toGain(0.5))
    , { waitMs: 3000 });

    await api.duck.set(true);
    await expectOnEveryClient("ducks with the GM's switch", (client) =>
      near(duck(client)?.gain, toGain(0.5)) && (client.mixer?.duckHolds ?? []).includes("gm")
    );

    await api.duck.set(false);
    await expectOnEveryClient("returns from Duck", (client) =>
      near(duck(client)?.gain, 1) && (client.mixer?.duckHolds ?? []).length === 0
    );
  } finally {
    await restoreDuckSettings();
  }
  return playlist;
}
