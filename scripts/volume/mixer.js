/**
 * @file mixer.js
 * @description Per-client gain stages behind every playlist sound: one master
 * node per playlist and audio channel, and one duck node per channel.
 *
 *   Sound gain -> playlist master -> channel duck -> context gainNode
 *
 * Foundry connects a Sound's gain to `sound.destination` on every play, so a
 * sound is routed by setting that property before it starts. The Sound's own
 * gain keeps Foundry's meaning (fades and the track's document volume).
 */
import { clampUnit, rampValueAt, resolveDuckLevel } from "../core-helpers.js";
import { Flags } from "../flag-service.js";
import { MODULE_ID, debug } from "../utils.js";

const DEFAULT_RAMP_MS = 120;
const CHANNELS = ["music", "environment", "interface"];
const DUCKED_CHANNELS = new Set(["music"]);

/** @type {Map<AudioContext, {channel: string|null, duck: GainNode}>} */
const channelStages = new Map();
/** @type {Map<string, Map<AudioContext, GainNode>>} Playlist id to its master node per context. */
const masterNodes = new Map();
/** Every node created here, so a Sound's routing can be checked. */
const ownedNodes = new WeakSet();
/** The last ramp scheduled on each node. */
const ramps = new WeakMap();
/** Named duck holds on this client: key to held gain. */
const duckHolds = new Map();

function channelName(context) {
  return CHANNELS.find((name) => game.audio?.[name] === context) ?? null;
}

function createStageNode(context, gain) {
  const node = context.createGain();
  const value = clampUnit(gain, 1);
  node.gain.setValueAtTime(value, Number(context.currentTime) || 0);
  ownedNodes.add(node);
  ramps.set(node, { from: value, to: value, startTime: 0, endTime: 0 });
  return node;
}

function rampTo(node, target, rampMs = DEFAULT_RAMP_MS) {
  const now = Number(node.context?.currentTime) || 0;
  const to = clampUnit(target, 1);
  const from = rampValueAt(ramps.get(node), now);
  const durationSec = from === to ? 0 : Math.max(0, Number(rampMs) || 0) / 1000;
  const param = node.gain;
  param.cancelScheduledValues(now);
  param.setValueAtTime(from, now);
  if (durationSec > 0) param.linearRampToValueAtTime(to, now + durationSec);
  else param.setValueAtTime(to, now);
  ramps.set(node, { from, to, startTime: now, endTime: now + durationSec });
}

function getChannelStage(context) {
  let stage = channelStages.get(context);
  if (stage) return stage;

  const channel = channelName(context);
  const duck = createStageNode(context, DUCKED_CHANNELS.has(channel) ? resolveDuckLevel(duckHolds.values()) : 1);
  duck.connect(context.gainNode ?? context.destination);
  stage = { channel, duck };
  channelStages.set(context, stage);
  return stage;
}

function getMasterNode(playlist, context) {
  let byContext = masterNodes.get(playlist.id);
  if (!byContext) {
    byContext = new Map();
    masterNodes.set(playlist.id, byContext);
  }

  let node = byContext.get(context);
  if (!node) {
    node = createStageNode(context, Flags.getPlaylistVolumeGain(playlist));
    node.connect(getChannelStage(context).duck);
    byContext.set(context, node);
  }
  return node;
}

function applyDuckLevel(fadeMs) {
  const level = resolveDuckLevel(duckHolds.values());
  for (const stage of channelStages.values()) {
    if (DUCKED_CHANNELS.has(stage.channel)) rampTo(stage.duck, level, fadeMs);
  }
  return level;
}

/**
 * Change the holds, ramp to the level they resolve to, and tell listeners on
 * this client when the level or the set of holds is different afterwards.
 * @param {() => void} change
 * @param {number} fadeMs
 * @returns {number} The level now in effect.
 */
function changeDuckHolds(change, fadeMs) {
  const before = `${resolveDuckLevel(duckHolds.values())}|${Array.from(duckHolds.keys()).join("|")}`;
  change();
  const level = applyDuckLevel(fadeMs);
  const holds = Array.from(duckHolds.keys());
  if (before !== `${level}|${holds.join("|")}`) {
    Hooks.callAll(`${MODULE_ID}.duckChanged`, { ducked: level < 1, level, holds, fadeMs });
  }
  return level;
}

export const Mixer = {
  /**
   * Send a playlist sound through its playlist's master node. A track that
   * ignores Playlist Volume joins after the master, at the channel's duck node.
   * @param {foundry.audio.Sound} sound
   * @param {PlaylistSound} ps The document the media belongs to.
   * @returns {boolean} Whether the sound is routed through the mixer.
   */
  route(sound, ps) {
    const context = sound?.context;
    const playlist = ps?.parent;
    if (typeof context?.createGain !== "function" || !playlist?.id) return false;

    try {
      const target = Flags.getSoundFlag(ps, "allowVolumeOverride")
        ? getChannelStage(context).duck
        : getMasterNode(playlist, context);
      const previous = sound.destination;
      if (previous === target) return true;

      sound.destination = target;
      // Foundry reconnects the pipeline on the next play. Media that is already
      // live is moved here: Sound#applyEffects would also cancel its scheduled
      // events, which carry the crossfade and end-of-track timers.
      if (previous && sound.gainNode) {
        try {
          sound.gainNode.disconnect(previous);
        } catch (_) {
          // The gain was not connected to the previous destination.
        }
        if (sound.playing) sound.gainNode.connect(target);
      }
      return true;
    } catch (err) {
      debug(`[Mixer] Could not route "${ps?.name}":`, err?.message ?? err);
      return false;
    }
  },

  /**
   * @param {foundry.audio.Sound} sound
   * @returns {boolean} Whether the sound's output goes through a mixer node.
   */
  isRouted(sound) {
    return ownedNodes.has(sound?.destination);
  },

  /**
   * Route every live playlist sound. Catches media that started before the
   * play wrapper was registered and a track whose routing flag changed.
   * @param {string} [reason]
   * @returns {number} How many sounds were moved.
   */
  sweep(reason = "sweep") {
    let moved = 0;
    for (const playlist of game.playlists ?? []) {
      for (const ps of playlist.sounds ?? []) {
        const sound = ps.sound;
        if (!sound?.playing) continue;
        const before = sound.destination;
        if (this.route(sound, ps) && sound.destination !== before) moved += 1;
      }
    }
    if (moved) debug(`[Mixer] Routed ${moved} live sound(s) (${reason}).`);
    return moved;
  },

  /**
   * Ramp a playlist's master node to its Playlist Volume.
   * @param {Playlist} playlist
   * @param {object} [options]
   * @param {number} [options.gain] Gain to use instead of the saved value, for a slider being dragged.
   * @param {number} [options.rampMs]
   */
  applyPlaylistVolume(playlist, { gain, rampMs = DEFAULT_RAMP_MS } = {}) {
    const byContext = masterNodes.get(playlist?.id);
    if (!byContext) return;
    const target = Number.isFinite(Number(gain)) ? clampUnit(gain, 1) : Flags.getPlaylistVolumeGain(playlist);
    for (const node of byContext.values()) rampTo(node, target, rampMs);
  },

  /**
   * Release a deleted playlist's nodes.
   * @param {string} playlistId
   */
  forgetPlaylist(playlistId) {
    const byContext = masterNodes.get(playlistId);
    if (!byContext) return;
    for (const node of byContext.values()) {
      try {
        node.disconnect();
      } catch (_) {
        // Already disconnected.
      }
    }
    masterNodes.delete(playlistId);
  },

  duck: {
    /**
     * Hold the ducked channels at a level on this client until the same key is
     * released. With several holds the lowest level applies.
     * @param {string} key
     * @param {object} [options]
     * @param {number} [options.level=0.3] Gain to hold, 0-1.
     * @param {number} [options.fadeMs]
     * @returns {number} The level now in effect.
     */
    hold(key, { level = 0.3, fadeMs = DEFAULT_RAMP_MS } = {}) {
      return changeDuckHolds(() => duckHolds.set(String(key), clampUnit(level, 1)), fadeMs);
    },

    /**
     * @param {string} key
     * @param {object} [options]
     * @param {number} [options.fadeMs]
     * @returns {number} The level now in effect.
     */
    release(key, { fadeMs = DEFAULT_RAMP_MS } = {}) {
      return changeDuckHolds(() => duckHolds.delete(String(key)), fadeMs);
    },

    /** @returns {number} The level the current holds resolve to. */
    level() {
      return resolveDuckLevel(duckHolds.values());
    },

    /**
     * @param {string} channel "music", "environment" or "interface".
     * @returns {number} The duck gain sounds on that channel get; 1 for a channel that is not ducked.
     */
    levelFor(channel) {
      return DUCKED_CHANNELS.has(channel) ? resolveDuckLevel(duckHolds.values()) : 1;
    },

    /** @returns {string[]} */
    holds() {
      return Array.from(duckHolds.keys());
    },
  },

  /**
   * JSON-safe snapshot for diagnostics.
   * @returns {object}
   */
  describe() {
    const playlists = [];
    for (const [playlistId, byContext] of masterNodes) {
      for (const [context, node] of byContext) {
        playlists.push({
          playlistId,
          channel: channelName(context),
          gain: Number(node.gain.value),
          target: ramps.get(node)?.to ?? null,
        });
      }
    }
    return {
      duckLevel: resolveDuckLevel(duckHolds.values()),
      duckHolds: Array.from(duckHolds.keys()),
      channels: Array.from(channelStages.values(), (stage) => ({
        channel: stage.channel,
        ducked: DUCKED_CHANNELS.has(stage.channel),
        gain: Number(stage.duck.gain.value),
      })),
      playlists,
    };
  },
};

export function registerMixerHooks() {
  Hooks.on("updatePlaylist", (playlist, changes) => {
    if (changes?.flags?.[MODULE_ID]) Mixer.applyPlaylistVolume(playlist);
  });
  Hooks.on("updatePlaylistSound", (ps, changes) => {
    const flags = changes?.flags?.[MODULE_ID];
    if (flags && Object.prototype.hasOwnProperty.call(flags, "allowVolumeOverride")) Mixer.sweep("routing flag");
  });
  Hooks.on("deletePlaylist", (playlist) => Mixer.forgetPlaylist(playlist?.id));
}
