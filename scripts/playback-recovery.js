/**
 * @file playback-recovery.js
 * @description Playback clock tracing, sparse clock recording, and owner-side overdue recovery.
 */
import { performCrossfade } from "./cross-fade.js";
import { Flags } from "./flag-service.js";
import { PlaybackClock } from "./playback-clock.js";
import { maybeLoopPlaylist } from "./playlist-loop.js";
import { Silence } from "./silence.js";
import { State } from "./state-manager.js";
import { getPlayableSoundsInOrder } from "./playlist/playable-order.js";
import { Mixer } from "./volume/mixer.js";
import {
  debug,
  MODULE_ID,
  isAudioUnlocked,
  PlaylistActionAuthority,
  waitForMedia,
} from "./utils.js";

const PLAYBACK_RECOVERY_IN_FLIGHT = new Set();
const PLAYBACK_RECOVERY_SEEN = new Map();
let playbackRecoveryWatchdog = null;
let playbackRecoveryCleanupHookRegistered = false;

function _describeActivePlaylists() {
  try {
    return game.playlists
      .filter((playlist) => playlist.playing)
      .map((playlist) => {
        const mode = Flags.getPlaybackMode(playlist).effective;
        const sounds = playlist.sounds
          .filter((sound) => sound.playing && !Flags.getSoundFlag(sound, "isSilenceGap"))
          .map((sound) => {
            const media = sound.sound;
            const audioState = media
              ? `audio=${media.playing ? "on" : "off"} vol=${Number(media.volume ?? 0).toFixed(3)} gain=${Number(media.gain?.value ?? 0).toFixed(3)}`
              : "audio=none";
            return `${sound.name} (${audioState})`;
          });
        return `${playlist.name} [${mode}: ${sounds.join(", ") || "no sounds"}]`;
      })
      .join(" | ") || "none";
  } catch (err) {
    return `unavailable (${err?.message ?? err})`;
  }
}

export function describeSoundAudio(soundDoc) {
  const media = soundDoc?.sound;
  if (!media) return { audio: "none" };
  return {
    audio: media.playing ? "on" : "off",
    loaded: !!media.loaded,
    volume: Number(media.volume ?? 0),
    gain: Number(media.gain?.value ?? 0),
    currentTime: Number(media.currentTime ?? 0),
    duration: Number(media.duration ?? 0),
    fading: State.isSoundFading(media),
  };
}

function _isSequentialOrShuffle(playlist) {
  return [
    CONST.PLAYLIST_MODES.SEQUENTIAL,
    CONST.PLAYLIST_MODES.SHUFFLE,
  ].includes(playlist?.mode);
}

function _getRecoverablePlayingSound(playlist) {
  if (!playlist?.playing || !_isSequentialOrShuffle(playlist)) return null;
  if (Flags.getPlaybackMode(playlist).soundscape) return null;
  return playlist.sounds.find((sound) =>
    sound.playing &&
    !sound.repeat &&
    !Flags.getSoundFlag(sound, "isSilenceGap")
  ) ?? null;
}

function _getNextSoundInPlaybackOrder(playlist, sourceSound) {
  const order = getPlayableSoundsInOrder(playlist);
  const idx = order.findIndex((sound) => sound.id === sourceSound?.id);
  if (idx < 0) return null;
  return order[idx + 1] ?? null;
}

function _markClockRecovered(playlist, clock) {
  if (!playlist?.id || !Number.isFinite(Number(clock?.clockSeq))) return;
  PLAYBACK_RECOVERY_SEEN.set(playlist.id, Number(clock.clockSeq));
}

function _wasClockRecovered(playlist, clock) {
  if (!playlist?.id || !Number.isFinite(Number(clock?.clockSeq))) return false;
  return PLAYBACK_RECOVERY_SEEN.get(playlist.id) === Number(clock.clockSeq);
}

async function _advanceAfterTrack(playlist, sourceSound, reason = "clock recovery") {
  const pendingFade = State.getEndOfTrackFade(sourceSound);
  if (pendingFade) {
    pendingFade.cancel?.();
    State.clearEndOfTrackFade(sourceSound);
  }

  const next = _getNextSoundInPlaybackOrder(playlist, sourceSound);
  debug(`[ClockRecovery] Advancing "${playlist.name}" after "${sourceSound.name}" (${reason}).`);
  if (next) {
    await playlist.playSound(next);
    return true;
  }

  const loopRestart = maybeLoopPlaylist(playlist);
  if (loopRestart) {
    await loopRestart;
    return true;
  }

  await playlist.stopAll();
  return true;
}

async function _bootstrapPlaybackClock(playlist, activeSound, reason) {
  if (!activeSound) {
    debug(`[ClockRecovery] No active sound available to bootstrap "${playlist.name}".`);
    return false;
  }

  const clock = await PlaybackClock.record(playlist, activeSound, activeSound.sound, {
    reason,
    force: true,
  });
  return !!clock;
}

export function queuePlaybackClockRecord(soundDoc, reason = "document playing", { force = false } = {}) {
  const playlist = soundDoc?.parent;
  if (!PlaylistActionAuthority.isAuthorizedGM()) return;
  const authorityToken = PlaylistActionAuthority.capture();
  if (!playlist?.isOwner || !soundDoc?.playing) return;
  if (!_isSequentialOrShuffle(playlist)) return;
  if (Flags.getPlaybackMode(playlist).soundscape) return;
  if (Flags.getSoundFlag(soundDoc, "isSilenceGap")) return;
  if (soundDoc.repeat) return;

  const attempt = async (label) => {
    if (!PlaylistActionAuthority.isCurrent(authorityToken)) return;
    if (!soundDoc.playing || PlaybackClock.get(playlist)?.soundId === soundDoc.id) return;
    if (!isAudioUnlocked() && !soundDoc.sound) {
      debug(`[Clock] Delaying clock record for "${soundDoc.name}" until Foundry audio is unlocked.`);
      return;
    }

    const pausedOffset = soundDoc.pausedTime == null ? null : Number(soundDoc.pausedTime);
    const offsetSec = Number.isFinite(pausedOffset) && pausedOffset > 0 ? pausedOffset : null;

    const recorded = await PlaybackClock.record(playlist, soundDoc, soundDoc.sound, {
      reason: `${reason}:${label}`,
      offsetSec,
      force,
    });
    if (recorded) return;

    if (!isAudioUnlocked()) {
      debug(`[Clock] Delaying media clock record for "${soundDoc.name}" until Foundry audio is unlocked.`);
      return;
    }

    const media = await waitForMedia(soundDoc);
    if (!PlaylistActionAuthority.isCurrent(authorityToken)) return;
    await PlaybackClock.record(playlist, soundDoc, media, {
      reason: `${reason}:${label}:media`,
      offsetSec,
      force,
    });
  };

  globalThis.setTimeout?.(() => {
    attempt("settled").catch((err) =>
      debug(`[Clock] Failed document clock record for "${soundDoc.name}":`, err?.message ?? err)
    );
  }, 0);

  globalThis.setTimeout?.(() => {
    attempt("late").catch((err) =>
      debug(`[Clock] Failed late document clock record for "${soundDoc.name}":`, err?.message ?? err)
    );
  }, 300);
}

async function _recoverOverdueSilenceGap(playlist, reason) {
  const state = State.getSilenceState(playlist);
  if (!state || state.cancelled || state.completed) return false;

  const expectedEndAt = Number(state.expectedEndAt);
  if (!Number.isFinite(expectedEndAt) || Date.now() <= expectedEndAt + PlaybackClock.RECOVERY_GRACE_MS) {
    return false;
  }

  debug(`[ClockRecovery] Completing overdue silent gap in "${playlist.name}" (${reason}).`);
  return Silence.completeGap(playlist, state, { reason: `clock:${reason}` });
}

async function _recoverOverduePlaylist(playlist, reason = "watchdog") {
  if (!PlaylistActionAuthority.isAuthorizedGM()) return false;
  const authorityToken = PlaylistActionAuthority.capture();
  if (!playlist?.isOwner || !playlist.playing) return false;
  if (!_isSequentialOrShuffle(playlist)) return false;
  if (Flags.getPlaybackMode(playlist).soundscape) return false;
  if (!isAudioUnlocked()) return false;

  const key = playlist.id;
  if (PLAYBACK_RECOVERY_IN_FLIGHT.has(key)) return false;

  PLAYBACK_RECOVERY_IN_FLIGHT.add(key);
  try {
    if (await _recoverOverdueSilenceGap(playlist, reason)) return true;
    if (!PlaylistActionAuthority.isCurrent(authorityToken)) return false;

    const playing = Array.from(playlist.sounds ?? []).filter(sound => sound.playing);
    if (playing.some(sound => Flags.getSoundFlag(sound, "isSilenceGap"))) return false;
    if (playing.length > 1) {
      // A committed incoming selection belongs to its original operation.
      // Keep its fade intact; only finish the outgoing document if its author
      // disappeared. Never select a third track from this intermediate state.
      const transition = playlist.getFlag(MODULE_ID, "crossfadeTransition");
      const incoming = playing.find(sound => sound.id === transition?.incomingSoundId);
      const outgoing = playing.find(sound => sound.id === transition?.outgoingSoundId);
      const authorConnected = Array.from(game.users ?? []).some(user =>
        String(user.id) === String(transition?.gmId) && user.active
      );
      if (playing.length === 2 && incoming && outgoing && !authorConnected) {
        await outgoing.update({ playing: false, pausedTime: null });
        return true;
      }
      return false;
    }

    const activeSound = _getRecoverablePlayingSound(playlist);
    if (!activeSound) return false;

    if (State.hasActiveLooper(activeSound)) {
      debug(`[ClockRecovery] Skipping "${activeSound.name}" - internal loop is active.`);
      return false;
    }

    let clock = PlaybackClock.get(playlist);
    if (!clock || clock.soundId !== activeSound.id) {
      await _bootstrapPlaybackClock(playlist, activeSound, `bootstrap:${reason}`);
      return false;
    }

    if (_wasClockRecovered(playlist, clock)) return false;

    // The last track is already fading out under its single terminal owner;
    // the clock is accounted for and must not trigger a second terminal fade.
    const terminal = State.getTerminalFade(playlist);
    if (terminal?.soundId === activeSound.id) {
      _markClockRecovered(playlist, clock);
      return false;
    }

    if (!PlaybackClock.isOverdue(playlist, clock)) return false;

    const mode = Flags.getPlaybackMode(playlist);

    if (mode.crossfade) {
      if (State.isPlaylistCrossfading(playlist)) {
        debug(`[ClockRecovery] "${playlist.name}" is already crossfading; skipping overdue recovery.`);
        return false;
      }
      debug(`[ClockRecovery] Triggering overdue crossfade for "${activeSound.name}" in "${playlist.name}".`);
      const recovered = await performCrossfade(playlist, activeSound, { recovery: true, reason });
      if (recovered) _markClockRecovered(playlist, clock);
      return recovered === true;
    }

    if (mode.silence) {
      debug(`[ClockRecovery] Starting overdue silent gap after "${activeSound.name}" in "${playlist.name}".`);
      const pendingFade = State.getEndOfTrackFade(activeSound);
      if (pendingFade) {
        pendingFade.cancel?.();
        State.clearEndOfTrackFade(activeSound);
      }
      const transition = await Silence.startGap(playlist, activeSound);
      if (transition.started) _markClockRecovered(playlist, clock);
      return transition.started;
    }

    const advanced = await _advanceAfterTrack(playlist, activeSound, reason);
    if (!advanced) return false;
    _markClockRecovered(playlist, clock);
    return true;
  } catch (err) {
    debug(`[ClockRecovery] Failed recovery for "${playlist?.name}":`, err?.message ?? err);
    return false;
  } finally {
    PLAYBACK_RECOVERY_IN_FLIGHT.delete(key);
  }
}

export function runPlaybackRecoveryWatchdog(reason = "watchdog") {
  if (!PlaylistActionAuthority.isAuthorizedGM()) return;
  return Promise.all(Array.from(game.playlists ?? [], playlist => _recoverOverduePlaylist(playlist, reason)));
}

export function startPlaybackRecoveryWatchdog() {
  if (!playbackRecoveryCleanupHookRegistered) {
    playbackRecoveryCleanupHookRegistered = true;
    Hooks.on("deletePlaylist", (playlist) => {
      const id = playlist?.id;
      if (!id) return;
      PLAYBACK_RECOVERY_IN_FLIGHT.delete(id);
      PLAYBACK_RECOVERY_SEEN.delete(id);
    });
  }
  if (playbackRecoveryWatchdog || !globalThis.setInterval) return;
  playbackRecoveryWatchdog = globalThis.setInterval(
    () => {
      // Every client: a live sound outside the mixer would ignore Playlist Volume.
      Mixer.sweep("interval");
      runPlaybackRecoveryWatchdog("interval");
    },
    PlaybackClock.WATCHDOG_INTERVAL_MS
  );
  globalThis.addEventListener?.("beforeunload", () => {
    if (playbackRecoveryWatchdog) globalThis.clearInterval(playbackRecoveryWatchdog);
    playbackRecoveryWatchdog = null;
  }, { once: true });
}

export function debugPlaybackTrace(message, playlist = null, extra = {}) {
  const playlistPart = playlist ? ` playlist="${playlist.name}"` : "";
  debug(`[PlaybackTrace] ${message}${playlistPart}`, {
    active: _describeActivePlaylists(),
    ...extra,
  });
}
