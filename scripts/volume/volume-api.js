/**
 * @file volume-api.js
 * @description The public `api.volume` and `api.duck` groups, and the
 * `volumeChanged` hook. Levels are slider positions, 0-1, like the sliders in
 * the Playlists sidebar; `describe()` reports the gains they turn into.
 */
import { Flags } from "../flag-service.js";
import { MODULE_ID } from "../utils.js";
import { Duck, GM_DUCK_KEY } from "./duck.js";
import { Mixer } from "./mixer.js";

const CHANNEL_SETTINGS = Object.freeze({
  music: "globalPlaylistVolume",
  environment: "globalAmbientVolume",
  interface: "globalInterfaceVolume",
});
const LEGACY_MESSAGE = "This playlist is still on volume normalization. It is converted the next time it stops playing.";

const toGain = (position) => foundry.audio.AudioHelper.inputToVolume(position);
const toPosition = (gain) => foundry.audio.AudioHelper.volumeToInput(gain);

function requireSound(sound) {
  if (!(sound instanceof PlaylistSound)) throw new TypeError("Expected PlaylistSound document");
}

function requirePlaylist(playlist) {
  if (!(playlist instanceof Playlist)) throw new TypeError("Expected Playlist document");
}

function requirePosition(position) {
  if (typeof position !== "number" || !Number.isFinite(position) || position < 0 || position > 1) {
    throw new RangeError("position must be a number between 0 and 1");
  }
}

function playlistPosition(playlist) {
  const key = Flags.isLegacyNormalized(playlist) ? "normalizedVolume" : "playlistVolume";
  const position = Number(Flags.getPlaylistFlag(playlist, key));
  return Number.isFinite(position) ? Math.max(0, Math.min(1, position)) : 1;
}

function channelGain(channel) {
  try {
    const value = Number(game.settings.get("core", CHANNEL_SETTINGS[channel]));
    return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 1;
  } catch (_) {
    return 1;
  }
}

export function createVolumeApi() {
  return {
    /**
     * A track's volume as its slider position.
     * @param {PlaylistSound} sound
     * @returns {number} 0-1.
     */
    getTrack(sound) {
      requireSound(sound);
      return toPosition(sound.volume);
    },

    /**
     * Set a track's volume for everyone. Needs ownership of the sound.
     * @param {PlaylistSound} sound
     * @param {number} position Slider position, 0-1.
     * @returns {Promise<number>} The position saved. Foundry stores the gain
     *   in steps of 0.01, so it can differ slightly from the one asked for.
     */
    async setTrack(sound, position) {
      requireSound(sound);
      requirePosition(position);
      if (!sound.isOwner) throw new Error("Only an owner of the sound can set its volume for everyone");
      if (Flags.overridesTrackGain(sound)) throw new Error(LEGACY_MESSAGE);
      await sound.update({ volume: toGain(position) });
      return toPosition(sound.volume);
    },

    /**
     * A playlist's Playlist Volume as its slider position.
     * @param {Playlist} playlist
     * @returns {number} 0-1.
     */
    getPlaylist(playlist) {
      requirePlaylist(playlist);
      return playlistPosition(playlist);
    },

    /**
     * Set a playlist's Playlist Volume for everyone. Needs ownership of the playlist.
     * @param {Playlist} playlist
     * @param {number} position Slider position, 0-1.
     * @returns {Promise<number>} The position written.
     */
    async setPlaylist(playlist, position) {
      requirePlaylist(playlist);
      requirePosition(position);
      if (!playlist.isOwner) throw new Error("Only an owner of the playlist can set its volume");
      if (Flags.isLegacyNormalized(playlist)) throw new Error(LEGACY_MESSAGE);
      await playlist.setFlag(MODULE_ID, "playlistVolume", position);
      return position;
    },

    /**
     * The gain stages a track passes through on this client, each a 0-1
     * multiplier, and their product. This is the level at rest: a fade or
     * crossfade in progress is not included.
     * @param {PlaylistSound} sound
     * @returns {{track: number, playlist: number, duck: number, channel: number, gain: number}}
     */
    describe(sound) {
      requireSound(sound);
      const playlist = sound.parent;
      // A sound's own channel is blank when it follows its playlist.
      const channelName = sound.channel || playlist?.channel || "music";
      const track = Flags.resolveTargetVolume(sound);
      const playlistGain = Flags.getSoundFlag(sound, "allowVolumeOverride") ? 1 : Flags.getPlaylistVolumeGain(playlist);
      const duck = Mixer.duck.levelFor(channelName);
      const channel = channelGain(channelName);
      return { track, playlist: playlistGain, duck, channel, gain: track * playlistGain * duck * channel };
    },
  };
}

export function createDuckApi() {
  const state = () => ({
    active: Duck.isActive(),
    level: Mixer.duck.level(),
    holds: Mixer.duck.holds(),
    settings: Duck.settings(),
  });

  const requireKey = (key) => {
    if (typeof key !== "string" || !key.trim()) throw new TypeError("Expected a hold key string");
    if (key === GM_DUCK_KEY) throw new Error(`The "${GM_DUCK_KEY}" hold belongs to the GM's Duck switch. Use duck.set() or duck.toggle().`);
  };

  return {
    /** @returns {boolean} Whether the GM's Duck switch is on. */
    isActive: () => Duck.isActive(),

    /**
     * Switch Duck for every client. GM only.
     * @param {boolean} active
     * @returns {Promise<boolean>} The state after the call.
     */
    async set(active) {
      if (!Duck.canControl()) throw new Error("Only a GM can switch Duck");
      return Duck.set(active === true);
    },

    /** @returns {Promise<boolean>} The state after the call. */
    async toggle() {
      if (!Duck.canControl()) throw new Error("Only a GM can switch Duck");
      return Duck.toggle();
    },

    /**
     * Duck the music on this client only, until the same key is released.
     * With several holds the lowest level applies. Call it on each client
     * that should duck, for example while that client plays a sound.
     * @param {string} key A name for this hold.
     * @param {object} [options]
     * @param {number} [options.level] Slider position to hold at, 0-1. Default: the Duck level setting.
     * @param {number} [options.fadeMs] Default: the Duck fade time setting.
     * @returns {{active: boolean, level: number, holds: string[], settings: object}}
     */
    hold(key, { level, fadeMs } = {}) {
      requireKey(key);
      const defaults = Duck.settings();
      if (level !== undefined) requirePosition(level);
      Mixer.duck.hold(key, {
        level: toGain(level ?? defaults.level),
        fadeMs: Number.isFinite(fadeMs) ? Math.max(0, fadeMs) : defaults.fadeMs,
      });
      return state();
    },

    /**
     * Release a hold made with `hold()` on this client.
     * @param {string} key
     * @param {object} [options]
     * @param {number} [options.fadeMs] Default: the Duck fade time setting.
     * @returns {{active: boolean, level: number, holds: string[], settings: object}}
     */
    release(key, { fadeMs } = {}) {
      requireKey(key);
      Mixer.duck.release(key, { fadeMs: Number.isFinite(fadeMs) ? Math.max(0, fadeMs) : Duck.settings().fadeMs });
      return state();
    },

    /**
     * @returns {{active: boolean, level: number, holds: string[], settings: {level: number, fadeMs: number}}}
     *   `active` is the GM's switch; `level` is the duck gain on this client; `settings.level` is a slider position.
     */
    state,
  };
}

function announce(type, playlist, sound, gain, userId) {
  Hooks.callAll(`${MODULE_ID}.volumeChanged`, {
    type,
    playlist,
    sound,
    position: type === "track" ? toPosition(gain) : playlistPosition(playlist),
    gain,
    userId,
  });
}

/** Fire `volumeChanged` on every client when a saved track or playlist level changes. */
export function registerVolumeApiHooks() {
  Hooks.on("updatePlaylist", (playlist, changes, _options, userId) => {
    const flags = changes?.flags?.[MODULE_ID];
    if (flags && Object.prototype.hasOwnProperty.call(flags, "playlistVolume")) {
      announce("playlist", playlist, null, Flags.getPlaylistVolumeGain(playlist), userId);
    }
    for (const change of Array.isArray(changes?.sounds) ? changes.sounds : []) {
      if (!Object.prototype.hasOwnProperty.call(change ?? {}, "volume")) continue;
      const sound = playlist.sounds?.get(change._id);
      if (sound) announce("track", playlist, sound, sound.volume, userId);
    }
  });
  Hooks.on("updatePlaylistSound", (sound, changes, _options, userId) => {
    if (!Object.prototype.hasOwnProperty.call(changes ?? {}, "volume")) return;
    announce("track", sound.parent, sound, sound.volume, userId);
  });
}
