// cross-fade.js - Automatic cross-fading for Foundry VTT playlists

import {
  audioTimerOptions,
  MODULE_ID,
  debug,
  waitForMedia,
  waitForAudioOrBrowserDelay,
  isAudioUnlocked,
  logFeature,
  LogSymbols,
  safeStop,
  getNextSequence,
  error,
  PlaylistActionAuthority,
} from "./utils.js";
import { cancelActiveFade, equalPowerCrossfade, fadeOutAndStop } from "./audio-fader.js";
import { Flags } from "./flag-service.js";
import { PlaybackClock } from "./playback-clock.js";
import { getPlayableSoundsInOrder } from "./playlist/playable-order.js";
import {
  activateCrossfadeSession,
  createCrossfadeSession,
  isCurrentCrossfadeSession,
  isLatestCrossfadeSession,
  settleCrossfadeSession,
} from "./playback/transition-session.js";
import { State } from "./state-manager.js";

const AudioTimeout = foundry.audio.AudioTimeout;
const PM = CONST.PLAYLIST_MODES;
const scheduleGenerations = new WeakMap();

function internalLoopOwnsPlayback(ps) {
  const looper = State.getActiveLooper(ps);
  if (looper && !looper.isDestroyed) return true;

  const config = Flags.getLoopConfig(ps);
  return Flags.isLoopConfigActive(config);
}

async function loadCrossfadeMedia(ps) {
  if (!ps) return null;
  if (!isAudioUnlocked()) {
    debug(`[CF] Skipping media load for "${ps.name}" until Foundry audio is unlocked.`);
    return null;
  }

  // Native preload creates the Sound before decoding has finished. Join that
  // load too: Sound.play() silently returns while its state is still LOADING.
  if (!ps.sound?.loaded && typeof ps.load === "function") {
    try {
      await ps.load();
    } catch (err) {
      debug(`[CF] Failed to load media for "${ps.name}":`, err?.message ?? err);
      if (!isAudioUnlocked()) return null;
    }
  }

  return waitForMedia(ps);
}

export function describeCrossfadeAudioGraph(sound) {
  if (!sound) {
    return {
      hasSound: false,
      playing: false,
      hasGain: false,
      hasContext: false,
    };
  }

  const gainValue = Number(sound.gain?.value);
  const volume = Number(sound.volume);
  const currentTime = Number(sound.currentTime);
  const duration = Number(sound.duration);

  return {
    hasSound: true,
    playing: Boolean(sound.playing),
    hasGain: Boolean(sound.gain),
    hasContext: Boolean(sound.context),
    contextState: sound.context?.state ?? null,
    gainValue: Number.isFinite(gainValue) ? Number(gainValue.toFixed(3)) : null,
    volume: Number.isFinite(volume) ? Number(volume.toFixed(3)) : null,
    currentTime: Number.isFinite(currentTime) ? Number(currentTime.toFixed(3)) : null,
    duration: Number.isFinite(duration) ? Number(duration.toFixed(3)) : null,
  };
}

async function waitForCrossfadeAudioGraph(sound, ps, timeoutMs = 1000) {
  const timeout = Math.max(0, Number(timeoutMs) || 0);
  const startedAt = Date.now();
  let loggedWait = false;

  while (Date.now() - startedAt <= timeout) {
    if (sound?.playing && sound.gain && sound.context) {
      if (loggedWait) {
        debug(`[CF] Audio graph became ready for "${ps?.name ?? "unknown"}".`, describeCrossfadeAudioGraph(sound));
      }
      return true;
    }

    if (!loggedWait) {
      loggedWait = true;
      debug(`[CF] Waiting for audio graph for "${ps?.name ?? "unknown"}".`, describeCrossfadeAudioGraph(sound));
    }

    await waitForAudioOrBrowserDelay(50);
  }

  debug(`[CF] Audio graph not ready for "${ps?.name ?? "unknown"}" after ${timeout}ms.`, describeCrossfadeAudioGraph(sound));
  return false;
}

/**
 * @param {PlaylistSound} ps
 * @param {object} [options]
 * @param {() => boolean} [options.isCurrent] Whether the owning transition is still current.
 * @param {boolean} [options.keepGain=false] Leave already-playing media at its current gain
 *   (a track handed back from the transition it was fading out of) instead of muting it.
 */
export async function prepareIncomingCrossfadeMedia(ps, { isCurrent = () => true, keepGain = false } = {}) {
  const sound = await loadCrossfadeMedia(ps);
  if (!sound || !isCurrent()) return null;

  if (!sound.playing) {
    try {
      cancelActiveFade(sound);
      // A first play has no gain node yet, so the volume setter is a no-op
      // there. Pass the mute through native play so the first rendered
      // quantum is already silent until the crossfade curve takes over.
      sound.volume = 0;
      await sound.play({ _fromCrossfade: true, volume: 0 });
    } catch (err) {
      debug(`[CF] Failed to start incoming crossfade media for "${ps.name}":`, err?.message ?? err);
      return null;
    }
  } else if (!State.isSoundFading(sound)) {
    try {
      cancelActiveFade(sound);
      if (!keepGain) sound.volume = 0;
    } catch (err) {
      debug(`[CF] Failed to prepare already-playing crossfade media for "${ps.name}":`, err?.message ?? err);
      return null;
    }
  }

  if (!sound.gain) {
    await waitForCrossfadeAudioGraph(sound, ps);
  }

  debug(`[CF] Incoming crossfade media prepared for "${ps.name}".`, describeCrossfadeAudioGraph(sound));

  return sound;
}

/**
 * Contains the core logic for performing a crossfade.
 * This can be called manually for a skip, or automatically by the scheduler.
 * @param {Playlist} playlist The playlist document.
 * @param {PlaylistSound} soundToFade The sound that needs to be faded out.
 * @param {object} [options]
 * @param {boolean} [options.recovery=false] Allow document advancement even if the owner media clock stalled.
 * @param {PlaylistSound} [options.incomingSound=null] Explicit incoming sound for manual targeted crossfades.
 * @param {string} [options.reason="auto"] Diagnostic reason for the transition.
 * @returns {Promise<boolean>} Whether a transition or terminal stop was successfully committed.
 */
export async function performCrossfade(playlist, soundToFade, { recovery = false, incomingSound = null, reason = "auto" } = {}) {
  const soundOut = soundToFade?.sound;
  if (!playlist || !soundToFade) return false;
  if (Flags.getSoundFlag(soundToFade, "isSilenceGap")) {
    debug(`[CF] Skipping ${reason} crossfade because the outgoing document is a temporary silence gap.`);
    cancelCrossfade(playlist);
    return false;
  }
  if (incomingSound && Flags.getSoundFlag(incomingSound, "isSilenceGap")) {
    debug(`[CF] Skipping ${reason} crossfade because the incoming document is a temporary silence gap.`);
    return false;
  }

  // Automatic transitions are authored by one deterministic GM. Explicit
  // user actions remain available to any GM who owns the playlist.
  const automatic = recovery || reason === "auto";
  const authorityToken = automatic ? PlaylistActionAuthority.capture() : null;
  if (!playlist.isOwner || !game.user?.isGM || (automatic && !PlaylistActionAuthority.isAuthorizedGM())) {
    debug(`[CF] Non-authority client skipping crossfade execution for "${soundToFade.name}".`);
    return false;
  }

  if (State.isPlaylistCrossfading(playlist)) {
    if (automatic) {
      debug(`[CF] Skipping ${reason} crossfade for "${soundToFade.name}" because another crossfade is already active.`);
      return false;
    }
    // A user interrupted the running transition. Hand it off so its incoming
    // track stays live as this transition's outgoing participant instead of
    // cancelling the playlist back to the track that was already fading out.
    await settleCrossfadeSession(playlist, {
      mode: "handoff",
      reason: `${reason} replaces the active transition`,
      retain: [incomingSound?.id],
    });
  }
  if (automatic && playlist.sounds.some(sound => sound !== soundToFade && sound.playing)) return false;

  if (!soundToFade.playing || (!soundOut?.playing && !recovery)) {
    debug(`[CF] Skipping crossfade for "${soundToFade.name}" because it is no longer actively playing.`);
    cancelCrossfade(playlist);
    return false;
  }
  if (recovery && !soundOut?.playing) {
    debug(`[CF] Recovery crossfade proceeding for "${soundToFade.name}" without live outgoing media (${reason}).`);
  }

  const fadeMs = Flags.getEffectiveCrossfadeDuration(playlist, soundToFade);
  if (fadeMs <= 0) return false;

  cancelCrossfade(playlist);

  debug(`[CF] ${recovery ? "Recovery" : reason} crossfade triggered for "${soundToFade.name}". Fading out over ${fadeMs}ms.`);

  // 1. Find the next track to play.
  const order = getPlayableSoundsInOrder(playlist);
  const currentIndex = order.findIndex((sound) => sound.id === soundToFade.id);
  const nextSound = currentIndex >= 0 ? order[currentIndex + 1] : null;
  let soundToPlay = incomingSound instanceof PlaylistSound ? incomingSound : nextSound;

  if (soundToPlay?.id === soundToFade.id) {
    debug(`[CF] Skipping crossfade because incoming and outgoing sound are the same.`);
    return false;
  }

  if (!soundToPlay && !incomingSound) {
    if (Flags.getPlaylistFlag(playlist, "loopPlaylist") && order.length > 0) {
      debug('[CF] Reached end of playlist; looping back to the start.');
      soundToPlay = order[0];
    }
  }

  if (!soundToPlay) {
    // The terminal fade has one owner. The automatic timer, clock recovery
    // and the track's natural end can all arrive for the same last track; the
    // first registers, the others defer to it instead of fading or stopping again.
    const existingTerminal = State.getTerminalFade(playlist);
    if (existingTerminal?.soundId === soundToFade.id) {
      debug(`[CF] Terminal fade for "${soundToFade.name}" is already owned (${existingTerminal.reason}); ${reason} defers to it.`);
      return true;
    }
    debug(`[CF] No next track found. Fading out "${soundToFade.name}" and stopping.`);
    let finished = false;
    const terminal = {
      soundId: soundToFade.id,
      reason: recovery ? `recovery:${reason}` : reason,
      finish(source = "timer") {
        if (finished) return false;
        finished = true;
        State.clearTerminalFade(playlist, terminal);
        if (automatic && !PlaylistActionAuthority.isCurrent(authorityToken)) return false;
        // A manual play during the fade owns the playlist now and must not be
        // stopped by this stale completion.
        const hasReplacement = playlist.sounds.some((sound) =>
          sound.id !== soundToFade.id &&
          sound.playing &&
          !Flags.getSoundFlag(sound, "isSilenceGap")
        );
        if (!playlist.playing || hasReplacement) return false;
        debug(`[CF] Stopping "${playlist.name}" at playlist end (${source}).`);
        Promise.resolve(playlist.stopAll()).catch((err) =>
          debug(`[CF] Failed to stop "${playlist.name}" at playlist end:`, err?.message ?? err)
        );
        return true;
      },
      cancel() {
        finished = true;
        State.clearTerminalFade(playlist, terminal);
      },
    };
    State.setTerminalFade(playlist, terminal);
    if (soundOut?.playing) {
      if (!State.isSoundFading(soundOut)) {
        fadeOutAndStop(soundOut, fadeMs).catch((err) =>
          debug(`[CF] Final fade failed for "${soundToFade.name}":`, err?.message ?? err)
        );
      }
      const finishAfterFade = () => terminal.finish("fade timer");
      AudioTimeout.wait(fadeMs, audioTimerOptions(soundOut)).then(finishAfterFade).catch(finishAfterFade);
    } else if (playlist.playing) {
      terminal.finish("no live media");
    } else {
      terminal.cancel();
    }
    return true;
  }

  // 2. Start playing the next track directly, bypassing Foundry's "stop current first" behavior.
  //    Register the transition before any await so pause/stop can settle it safely.
  //    Media that is already live (the track a handed-off transition was fading
  //    out, selected again by Previous) keeps its gain and fades in from there.
  const retainIncomingGain = soundToPlay.sound?.playing === true;
  const sharedTargetVolIn = Flags.resolveSharedTargetVolume(soundToPlay);
  const targetVolIn = Flags.resolveTargetVolume(soundToPlay, { sharedVolume: sharedTargetVolIn });
  const transitionSession = createCrossfadeSession({
    playlist,
    outgoingDocument: soundToFade,
    incomingDocument: soundToPlay,
    outgoingSound: soundOut,
    durationMs: fadeMs,
    outgoingTargetVolume: Flags.resolveTargetVolume(soundToFade),
    source: recovery ? "recovery:" + reason : reason,
    onComplete: () => {
      debug(`[CF] Crossfade complete: "${soundToFade.name}" -> "${soundToPlay.name}"`);
      Hooks.callAll("the-sound-of-silence.crossfadeComplete", {
        playlist,
        fromSound: soundToFade,
        toSound: soundToPlay,
      });
    },
  });
  let crossfadeSuccessful = false;
  const incomingWasPlaying = soundToPlay.playing === true;
  let incomingDocumentCommitted = false;
  let outgoingDocumentCommitted = false;
  const transition = {
    incomingSoundId: soundToPlay.id,
    outgoingSoundId: soundToFade.id,
    fadeMs,
    targetVolIn: sharedTargetVolIn,
    seq: getNextSequence(playlist.id),
    gmId: game.user.id,
  };

  try {
    if (automatic && !PlaylistActionAuthority.isCurrent(authorityToken)) return false;
    // Recovery sees two playing documents during the load. It must never
    // mistake this pair for an old fade left by a different, disconnected GM.
    // Retire that recipe in the same write as the new selection. Manual fades
    // still publish their own recipe only after the incoming media is ready.
    const prior = !automatic && playlist.getFlag(MODULE_ID, "crossfadeTransition");
    const replacesPriorPair = prior && prior.gmId !== game.user.id && (
      (prior.outgoingSoundId === soundToFade.id && prior.incomingSoundId === soundToPlay.id) ||
      (prior.outgoingSoundId === soundToPlay.id && prior.incomingSoundId === soundToFade.id)
    );
    if (automatic || replacesPriorPair) {
      await playlist.update({
        sounds: [{ _id: soundToPlay.id, playing: true, pausedTime: null }],
        [`flags.${MODULE_ID}.crossfadeTransition`]: automatic ? transition : null,
      }, { render: false });
    } else {
      await soundToPlay.update({ playing: true, pausedTime: null }, { render: false });
    }
    incomingDocumentCommitted = true;

    // Directly load and play the audio, bypassing native sync/autoplay.
    const soundIn = await prepareIncomingCrossfadeMedia(soundToPlay, {
      isCurrent: () => isCurrentCrossfadeSession(transitionSession),
      keepGain: retainIncomingGain,
    });
    if (!isCurrentCrossfadeSession(transitionSession)) {
      if (soundIn?.playing) safeStop(soundIn, "stale incoming crossfade media");
      return false;
    }
    transitionSession.incomingSound = soundIn;
    transitionSession.incomingTargetVolume = targetVolIn;
    if (!soundIn) {
      debug(`[CF] Failed to load incoming sound "${soundToPlay.name}". Publishing document-only transition.`);
    } else {
      PlaybackClock.record(playlist, soundToPlay, soundIn, {
        reason: recovery ? `crossfade recovery:${reason}` : "crossfade",
      }).catch((err) => debug(`[CF] Failed to record incoming playback clock:`, err?.message ?? err));
    }

    // Cancel Foundry's built-in _scheduleFadeOut on both sounds.
    // When third-party modules force a non-zero playlist.fade, _onStart() schedules
    // an independent fade-out near the end of the track that competes with our
    // crossfade timer and can destroy our setValueCurveAtTime curves.
    if (typeof soundToFade._cancelFadeOut === "function") {
      soundToFade._cancelFadeOut();
    }
    if (typeof soundToPlay._cancelFadeOut === "function") {
      soundToPlay._cancelFadeOut();
    }

    // Emit crossfade start event
    Hooks.callAll('the-sound-of-silence.crossfadeStart', {
      playlist,
      fromSound: soundToFade,
      toSound: soundToPlay,
      duration: fadeMs
    });

    State.recordCrossfade(fadeMs);

    // 3. Perform the equal-power crossfade, passing the normalized target volume
    //    explicitly so it doesn't rely on _manager.volume (which may be stale).
    debug(`[CF] Crossfading from "${soundToFade.name}" to "${soundToPlay.name}" (targetVol=${targetVolIn.toFixed(3)}).`);
    const canLocalCrossfade = !!(soundOut?.playing && soundOut?.gain && soundIn?.gain);
    const startVolIn = retainIncomingGain && Number.isFinite(Number(soundIn?.gain?.value))
      ? Number(soundIn.gain.value)
      : 0;
    let fadeTokens = null;
    if (canLocalCrossfade) {
      fadeTokens = equalPowerCrossfade(soundOut, soundIn, fadeMs, { targetVolIn, startVolIn });
    } else if (soundIn) {
      debug(`[CF] Local equal-power crossfade unavailable; snapping "${soundToPlay.name}" to target volume.`);
      soundIn.volume = targetVolIn;
    } else {
      debug(`[CF] Local incoming media unavailable; clients will use the replicated transition.`);
    }

    if (!activateCrossfadeSession(transitionSession, {
      outgoingSound: soundOut,
      incomingSound: soundIn,
      incomingTargetVolume: targetVolIn,
      fadeTokens,
    })) {
      if (soundIn?.playing) safeStop(soundIn, "cancelled crossfade activation");
      return false;
    }

    // 4. Replicate the crossfade to non-GM clients BEFORE marking the outgoing sound
    //    as stopped — ensures clients receive the instruction while the outgoing sound
    //    is still playing so they can apply the equal-power curves.
    if (!automatic) await playlist.setFlag(MODULE_ID, "crossfadeTransition", transition);

    // Pause/stop or a replacement transition may settle this session while
    // the replication document update is in flight. A normally completed
    // zero-duration session may still finish the outgoing document commit.
    const currentSession = State.getCrossfadeSession(playlist);
    const completedWithoutReplacement =
      !currentSession &&
      isLatestCrossfadeSession(transitionSession) &&
      transitionSession.settlementMode === "complete" &&
      ["settling", "completed"].includes(transitionSession.status);
    if (!isCurrentCrossfadeSession(transitionSession) && !completedWithoutReplacement) {
      return false;
    }

    // 5. Immediately update the outgoing sound's document state for UI purposes.
    //    The audio continues playing/fading, but the UI shows the new track as current.
    //    Omit render: false so Foundry re-renders the playlist UI on ALL clients.
    await soundToFade.update({ playing: false, pausedTime: null });
    outgoingDocumentCommitted = true;

    crossfadeSuccessful = true;

  } catch (err) {
    error("[Crossfade] Error:", err);
    await transitionSession?.settle({ mode: "cancel", reason: "crossfade error" });
  } finally {
    if (!crossfadeSuccessful) {
      await transitionSession?.settle({ mode: "cancel", reason: "crossfade did not commit" });
      if (
        incomingDocumentCommitted &&
        !incomingWasPlaying &&
        !outgoingDocumentCommitted &&
        isLatestCrossfadeSession(transitionSession) &&
        transitionSession.settlementMode !== "complete" &&
        soundToPlay.playing === true &&
        soundToFade.playing === true
      ) {
        try {
          await soundToPlay.update(
            { playing: false, pausedTime: null },
            { render: false, _sosCrossfadeRollback: true }
          );
          debug(`[CF] Rolled back incoming document "${soundToPlay.name}" after unsuccessful commit.`);
        } catch (rollbackError) {
          error(`[Crossfade] Failed to roll back incoming document "${soundToPlay.name}":`, rollbackError);
        }
      }
    }
  }
  return crossfadeSuccessful;
}

/**
 * Clears any pending cross-fade timeout for the given playlist. Also cleans up
 * any one-shot "play" event listeners that haven't fired yet.
 * @param {Playlist} playlist The playlist for which to cancel the crossfade.
 */
export function cancelCrossfade(playlist) {
  scheduleGenerations.set(playlist, (scheduleGenerations.get(playlist) ?? 0) + 1);
  const handle = State.getCrossfadeTimer(playlist);
  if (handle) {
    logFeature(LogSymbols.CROSSFADE_CANCEL, 'CF', `Cancel: ${playlist.name}`);

    // The handle from sound.schedule() is a promise with a .timeout property
    if (handle.timeout) {
      handle.timeout.cancel();
    }
  }
  State.clearCrossfadeTimer(playlist);

  const waiter = State.getPlayWaiter(playlist);
  if (waiter) {
    try {
      waiter.sound?.removeEventListener?.("play", waiter.onPlay);
    } catch (_) { /* no-op */ }
    State.clearPlayWaiter(playlist);
  }
}

/**
 * Arms a timer that will trigger `performCrossfade` at the correct time for a given sound.
 * This is scheduled so the fade-out of the current track finishes as the track itself ends.
 * @param {Playlist} playlist The parent playlist document.
 * @param {PlaylistSound} ps The PlaylistSound that was just started and needs a crossfade scheduled.
 * @param {object} [options]
 * @param {boolean} [options.force=false] Cancel and replace an existing timer for the same sound.
 */
export async function scheduleCrossfade(playlist, ps, { force = false } = {}) {
  if (!playlist?.isOwner || !PlaylistActionAuthority.isAuthorizedGM() || !ps) return;
  const authorityToken = PlaylistActionAuthority.capture();
  if (State.isPlaylistCrossfading(playlist)) return;
  if (Array.from(playlist.sounds ?? []).filter(sound => sound.playing && !Flags.getSoundFlag(sound, "isSilenceGap")).length > 1) return;
  if (Flags.getSoundFlag(ps, "isSilenceGap")) return;
  if (![PM.SEQUENTIAL, PM.SHUFFLE].includes(playlist.mode)) return;
  if (!Flags.getPlaybackMode(playlist).crossfade) return;

  // Guard: Skip if we already have a timer scheduled for this exact sound
  const existingTimer = State.getCrossfadeTimer(playlist);
  if (existingTimer?.soundId === ps.id) {
    const isCancelled = !!existingTimer.timeout?.cancelled;
    if (!force && !isCancelled) {
      debug(`[CF] Timer already scheduled for "${ps.name}", skipping duplicate.`);
      return;
    }
    debug(`[CF] Re-arming ${isCancelled ? "cancelled " : ""}timer for "${ps.name}".`);
  }

  // Use the same logic as performCrossfade to get the fade duration
  const fadeMs = Flags.getCrossfadeDuration(playlist);

  if (fadeMs <= 0) return;
  if (ps.repeat) return;
  if (internalLoopOwnsPlayback(ps)) {
    debug(`[CF] Skipping auto crossfade schedule for "${ps.name}" because internal loop owns playback.`);
    return;
  }

  cancelCrossfade(playlist);

  const scheduleGeneration = scheduleGenerations.get(playlist);
  const isCurrentSchedule = () => PlaylistActionAuthority.isCurrent(authorityToken) &&
    scheduleGenerations.get(playlist) === scheduleGeneration;
  const sound = await waitForMedia(ps);
  if (!sound || !isCurrentSchedule()) return;

  function armTimer() {
    if (!isCurrentSchedule() || State.isPlaylistCrossfading(playlist)) return;
    State.clearPlayWaiter(playlist);  //  Use State manager

    if (!ps.playing || !sound.playing) {
      debug(`[CF] Skipping auto crossfade - "${ps.name}" is not actively playing.`);
      return;
    }

    const dur = Number(sound.duration);

    if (!Number.isFinite(dur) || dur <= 0) {
      debug(`[CF] Skipping auto crossfade – invalid duration for "${ps.name}".`);
      return;
    }

    // Clamp to half the track like Foundry's own fadeDuration, so a crossfade
    // longer than the track does not fire at 0s and skip straight through it.
    const effectiveFadeMs = Flags.getEffectiveCrossfadeDuration(playlist, ps);
    const fireAt = Math.max(0, dur - (effectiveFadeMs / 1000));
    const currentTime = Number(sound.currentTime);

    if (!Number.isFinite(currentTime)) {
      debug(`[CF] Skipping auto crossfade - invalid currentTime for "${ps.name}".`);
      return;
    }

    if (currentTime >= fireAt) {
      void performCrossfade(playlist, ps);
      return;
    }

    logFeature(LogSymbols.CROSSFADE_SCHEDULE, 'CF', `Schedule: ${ps.name} @ ${fireAt.toFixed(2)}s (${effectiveFadeMs}ms)`);

    const handle = sound.schedule(() => {
      if (!isCurrentSchedule()) return;
      debug(`[CF] 🔥 Automatic timer fired!`);
      performCrossfade(playlist, ps);
    }, fireAt);

    State.setCrossfadeTimer(playlist, { ...handle, soundId: ps.id }); //  Use State manager
  }

  if (sound.playing) {
    armTimer();
  } else {
    const onPlay = () => armTimer();
    try {
      sound.addEventListener("play", onPlay, { once: true });
      State.setPlayWaiter(playlist, { sound, onPlay });  //  Use State manager
    } catch {
      armTimer();
    }
  }
}
