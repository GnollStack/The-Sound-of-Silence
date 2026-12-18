// audio-fader.js - Advanced audio fading utilities for Foundry VTT

import { audioTimerOptions, debug, MODULE_ID, ensureAudioContext, findPlaylistSoundForSound, safeStop } from "./utils.js";
import { Flags } from "./flag-service.js";
import { State } from "./state-manager.js";

const AudioTimeout = foundry.audio.AudioTimeout;

/** Grace added to a token's own duration before it counts as abandoned. */
export const STALE_FADE_TOKEN_GRACE_MS = 5000;

/**
 * Whether a fade token has outlived its own duration by more than the grace
 * period. Gain level says nothing about staleness: every fade passes through
 * near-silent and near-full values, and a startup reservation sits at zero
 * while media loads.
 * @param {object|null|undefined} token
 * @param {number} [now]
 * @returns {boolean}
 */
export function isFadeTokenStale(token, now = Date.now()) {
  if (!token) return false;
  const startedAt = Number(token.startedAt);
  if (!Number.isFinite(startedAt)) return false;
  const duration = Math.max(0, Number(token.duration) || 0);
  return now - startedAt > duration + STALE_FADE_TOKEN_GRACE_MS;
}

/**
 * Length of the short fade that precedes a cut which would otherwise land on
 * a live waveform (Pause, closing a preview, restarting during a Stop fade).
 */
export const DECLICK_FADE_MS = 50;

/** Fade token purpose of a fade that ends by stopping its media. */
export const STOP_FADE_PURPOSE = "stop";

/**
 * Whether a Stop already owns this media: its fade will end in a stop, so no
 * other Stop path has to fade or stop it again.
 * @param {Sound} sound
 * @returns {boolean}
 */
export function isStopFade(sound) {
  return State.getFadeToken(sound)?.purpose === STOP_FADE_PURPOSE;
}

/**
 * Stop live media behind a short native fade instead of cutting it. The fade
 * and the stop are one Foundry operation, so nothing is scheduled on media
 * that has already stopped.
 * @param {Sound} sound
 * @param {string} [context]
 * @returns {Promise<boolean>} False when the media was not playing.
 */
export function declickStop(sound, context = "declick") {
  if (!sound?.playing) return Promise.resolve(false);
  try {
    return Promise.resolve(sound.stop({ fade: DECLICK_FADE_MS, volume: 0 }))
      .then(() => true)
      .catch((err) => {
        debug(`[AF] Declick stop failed (${context}).`, err?.message ?? err);
        return false;
      });
  } catch (err) {
    debug(`[AF] Declick stop failed (${context}).`, err?.message ?? err);
    return Promise.resolve(false);
  }
}

const MIN_CURVE_RESOLUTION = 64;
const MAX_CURVE_RESOLUTION = 256;
const SAMPLES_PER_SECOND = 64; // Target samples per second of fade duration

/**
 * Calculates the appropriate curve resolution based on fade duration.
 * Longer fades get more samples to avoid audible stepping artifacts.
 * @param {number} durationMs - Fade duration in milliseconds
 * @returns {number} Resolution (sample count) for the curve
 */
function calculateResolution(durationMs) {
  const durationSec = durationMs / 1000;
  const calculated = Math.round(durationSec * SAMPLES_PER_SECOND);
  return Math.min(MAX_CURVE_RESOLUTION, Math.max(MIN_CURVE_RESOLUTION, calculated));
}

/**
 * Generates an exponential fade curve that sounds perceptually linear to human hearing.
 * Uses the formula: volume = start * (target/start)^progress
 * This compensates for the logarithmic nature of human hearing.
 *
 * @param {number} startVol Starting volume (0 to 1)
 * @param {number} targetVol Target volume (0 to 1)
 * @param {number} resolution Number of samples in the curve
 * @returns {Float32Array} Curve data for setValueCurveAtTime
 */
function generateExponentialCurve(startVol, targetVol, resolution) {
  const curve = new Float32Array(resolution);

  // Validate inputs - handle NaN or invalid values
  if (!Number.isFinite(startVol)) startVol = 0;
  if (!Number.isFinite(targetVol)) targetVol = 1;

  // Clamp to valid range
  startVol = Math.max(0, Math.min(1, startVol));
  targetVol = Math.max(0, Math.min(1, targetVol));

  // Handle edge case: fading to/from zero requires special handling
  // since log(0) is undefined. Use a tiny epsilon instead.
  const EPSILON = 0.0001;
  const safeStart = Math.max(EPSILON, startVol);
  const safeTarget = Math.max(EPSILON, targetVol);

  // Exponential curve: v(t) = start * (target/start)^t
  // This is perceptually linear because human hearing is logarithmic
  const ratio = safeTarget / safeStart;

  for (let i = 0; i < resolution; i++) {
    const progress = i / (resolution - 1);
    curve[i] = safeStart * Math.pow(ratio, progress);

    // Clamp to valid range
    curve[i] = Math.max(0, Math.min(1, curve[i]));
  }

  // Ensure exact endpoints
  curve[0] = startVol;
  curve[resolution - 1] = targetVol;

  return curve;
}

/**
 * Generates a linear fade curve (straight-line interpolation).
 * Volume changes at a constant rate. Sounds perceptually "fast then slow"
 * due to logarithmic human hearing.
 *
 * @param {number} startVol Starting volume (0 to 1)
 * @param {number} targetVol Target volume (0 to 1)
 * @param {number} resolution Number of samples in the curve
 * @returns {Float32Array} Curve data for setValueCurveAtTime
 */
function generateLinearCurve(startVol, targetVol, resolution) {
  const curve = new Float32Array(resolution);

  if (!Number.isFinite(startVol)) startVol = 0;
  if (!Number.isFinite(targetVol)) targetVol = 1;

  startVol = Math.max(0, Math.min(1, startVol));
  targetVol = Math.max(0, Math.min(1, targetVol));

  for (let i = 0; i < resolution; i++) {
    const progress = i / (resolution - 1);
    curve[i] = startVol + (targetVol - startVol) * progress;
    curve[i] = Math.max(0, Math.min(1, curve[i]));
  }

  curve[0] = startVol;
  curve[resolution - 1] = targetVol;

  return curve;
}

/**
 * Generates an S-Curve fade using Hermite smoothstep interpolation.
 * Eases in gently, accelerates through the middle, eases out gently.
 * Formula: 3t² - 2t³
 *
 * @param {number} startVol Starting volume (0 to 1)
 * @param {number} targetVol Target volume (0 to 1)
 * @param {number} resolution Number of samples in the curve
 * @returns {Float32Array} Curve data for setValueCurveAtTime
 */
function generateSCurve(startVol, targetVol, resolution) {
  const curve = new Float32Array(resolution);

  if (!Number.isFinite(startVol)) startVol = 0;
  if (!Number.isFinite(targetVol)) targetVol = 1;

  startVol = Math.max(0, Math.min(1, startVol));
  targetVol = Math.max(0, Math.min(1, targetVol));

  for (let i = 0; i < resolution; i++) {
    const t = i / (resolution - 1);
    const smoothed = t * t * (3 - 2 * t); // Hermite smoothstep
    curve[i] = startVol + (targetVol - startVol) * smoothed;
    curve[i] = Math.max(0, Math.min(1, curve[i]));
  }

  curve[0] = startVol;
  curve[resolution - 1] = targetVol;

  return curve;
}

/**
 * Generates a steep fade curve with fast initial change and gradual approach.
 * Front-loads the volume change for a more dramatic effect.
 * Formula: 1 - (1-t)³ (inverse cubic ease-out)
 *
 * @param {number} startVol Starting volume (0 to 1)
 * @param {number} targetVol Target volume (0 to 1)
 * @param {number} resolution Number of samples in the curve
 * @returns {Float32Array} Curve data for setValueCurveAtTime
 */
function generateSteepCurve(startVol, targetVol, resolution) {
  const curve = new Float32Array(resolution);

  if (!Number.isFinite(startVol)) startVol = 0;
  if (!Number.isFinite(targetVol)) targetVol = 1;

  startVol = Math.max(0, Math.min(1, startVol));
  targetVol = Math.max(0, Math.min(1, targetVol));

  for (let i = 0; i < resolution; i++) {
    const t = i / (resolution - 1);
    const steep = 1 - Math.pow(1 - t, 3); // Inverse cubic ease-out
    curve[i] = startVol + (targetVol - startVol) * steep;
    curve[i] = Math.max(0, Math.min(1, curve[i]));
  }

  curve[0] = startVol;
  curve[resolution - 1] = targetVol;

  return curve;
}

/**
 * Reads the fade curve type from module settings for the given direction.
 * @param {"in"|"out"} direction Whether this is a fade-in or fade-out
 * @returns {string} The curve type key (e.g. "logarithmic", "linear", "s-curve", "steep")
 */
function getFadeCurveType(direction) {
  const key = direction === "in" ? "fadeInCurveType" : "fadeOutCurveType";
  try {
    return game.settings.get(MODULE_ID, key) || "logarithmic";
  } catch (_) {
    // Settings not yet registered — use default
    return "logarithmic";
  }
}

/**
 * Dispatcher that generates a fade curve for the given curve type.
 *
 * @param {number} startVol Starting volume (0 to 1)
 * @param {number} targetVol Target volume (0 to 1)
 * @param {number} resolution Number of samples in the curve
 * @param {string} curveType The curve type key
 * @returns {Float32Array} Curve data for setValueCurveAtTime
 */
function generateFadeCurve(startVol, targetVol, resolution, curveType) {
  switch (curveType) {
    case "linear":
      return generateLinearCurve(startVol, targetVol, resolution);
    case "s-curve":
      return generateSCurve(startVol, targetVol, resolution);
    case "steep":
      return generateSteepCurve(startVol, targetVol, resolution);
    case "logarithmic":
    default:
      return generateExponentialCurve(startVol, targetVol, resolution);
  }
}

// --- Fader Functions ---

function clampVolume(value, fallback = 0) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(1, num));
}

function clearFadeTokenAfter(sound, token, durationMs, bufferMs = 50) {
  if (!token) return;
  const release = () => {
    if (!State.clearFadingSound(sound, token)) return;
    reapplyDeferredTargetVolume(sound, token);
  };
  AudioTimeout.wait(Math.max(0, Number(durationMs) || 0) + bufferMs, audioTimerOptions(sound))
    .then(release)
    .catch(release);
}

/**
 * A track volume change made while a fade ran is deferred by the fade
 * guards. Once a fade-in or
 * crossfade-in has released its sound, apply the current target so the sound
 * does not sit at the level captured when the fade was scheduled.
 * @param {Sound} sound
 * @param {object} token The token that just released the sound.
 */
function reapplyDeferredTargetVolume(sound, token) {
  if (!(Number(token?.targetVol) > 0)) return;
  if (!sound?.playing || !sound.gain || State.isSoundFading(sound)) return;

  const ps = findPlaylistSoundForSound(sound);
  if (!(ps instanceof PlaylistSound) || ps.playing !== true || ps.sound !== sound) return;

  try {
    const target = Number(Flags.resolveTargetVolume(ps));
    const current = Number(sound.gain.value);
    if (!Number.isFinite(target) || !Number.isFinite(current) || Math.abs(current - target) <= 0.002) return;
    debug(`[AF] Applying deferred volume for "${ps.name}": ${current.toFixed(3)} -> ${target.toFixed(3)}`);
    sound.volume = target;
  } catch (err) {
    debug(`[AF] Could not apply deferred volume:`, err?.message ?? err);
  }
}

/**
 * Run a callback when a Sound reaches a playback time, on that Sound's own
 * audio clock (its document's channel) so a background tab cannot delay it.
 * Returns a handle with `cancel()` and `cancelled`, like an AudioTimeout.
 * @param {Sound} sound
 * @param {number} playbackTime Seconds into the track.
 * @param {() => void} callback
 */
function scheduleAtPlaybackTime(sound, playbackTime, callback) {
  if (typeof sound?.schedule === "function") {
    const handle = sound.schedule(() => callback(), playbackTime);
    handle?.catch?.(() => {});
    return {
      get cancelled() {
        return Boolean(handle?.timeout?.cancelled);
      },
      cancel() {
        try {
          sound.unschedule(handle);
        } catch (_) {
          handle?.timeout?.cancel?.();
        }
      },
    };
  }
  const currentTime = Number(sound?.currentTime);
  const delayMs = Math.max(0, (playbackTime - (Number.isFinite(currentTime) ? currentTime : 0)) * 1000);
  const timeout = new AudioTimeout(delayMs, audioTimerOptions(sound));
  timeout.complete.then(() => {
    if (!timeout.cancelled) callback();
  });
  return timeout;
}

function isCurveEventCollision(err) {
  const message = String(err?.message ?? err ?? "");
  return /curve event|setValueCurveAtTime/i.test(message);
}

function useRampSampleFallback() {
  const ua = String(globalThis.navigator?.userAgent ?? "");
  return /\bFirefox\//i.test(ua);
}

function scheduleCurveAsRamps(gain, context, curve, startTime, durationSec, label = "gain") {
  const now = Number(context?.currentTime);
  const currentTime = Number.isFinite(now) ? now : 0;
  const safeStartTime = Math.max(Number(startTime) || currentTime, currentTime + 0.001);
  const safeDuration = Math.max(0, Number(durationSec) || 0);
  const lastIndex = curve.length - 1;

  gain.setValueAtTime(clampVolume(curve[0], 0), safeStartTime);

  if (lastIndex <= 0 || safeDuration <= 0) return;

  for (let i = 1; i < curve.length; i++) {
    const time = safeStartTime + (safeDuration * i / lastIndex);
    gain.linearRampToValueAtTime(clampVolume(curve[i], 0), time);
  }

  debug(`[AF] ${label}: Scheduled Firefox-compatible sampled ramps (${curve.length} samples).`);
}

function scheduleGainCurve(gain, context, curve, startTime, durationSec, label = "gain") {
  if (useRampSampleFallback()) {
    scheduleCurveAsRamps(gain, context, curve, startTime, durationSec, label);
    return;
  }

  try {
    gain.setValueCurveAtTime(curve, startTime, durationSec);
  } catch (err) {
    if (!isCurveEventCollision(err)) throw err;
    debug(`[AF] ${label}: Curve collision; falling back to sampled ramps.`);
    gain.cancelScheduledValues(0);
    scheduleCurveAsRamps(gain, context, curve, startTime, durationSec, label);
  }
}

function cancelGainAutomation(gain, context, value, label = "gain") {
  const now = Number(context?.currentTime);
  const when = Number.isFinite(now) ? now : 0;
  const safeValue = clampVolume(value, 0);

  try {
    if (typeof gain.cancelAndHoldAtTime === "function") {
      gain.cancelAndHoldAtTime(when);
    } else {
      gain.cancelScheduledValues(when);
    }
  } catch (err) {
    if (!isCurveEventCollision(err)) throw err;
    debug(`[AF] ${label}: Firefox-safe full automation cancel after curve collision.`);
    gain.cancelScheduledValues(0);
  }

  try {
    gain.setValueAtTime(safeValue, when);
  } catch (err) {
    if (!isCurveEventCollision(err)) throw err;
    debug(`[AF] ${label}: Retrying setValueAtTime after full curve cancellation.`);
    gain.cancelScheduledValues(0);
    gain.setValueAtTime(safeValue, when);
  }
}

export function cancelActiveFade(sound) {
  const gain = sound?.gain;
  const context = sound?.context;
  if (!gain || !context) {
    if (sound) State.clearFadingSound(sound);
    return;
  }

  const currentValue = Number.isFinite(gain.value)
    ? gain.value
    : clampVolume(sound.volume, 0);

  cancelGainAutomation(gain, context, currentValue, "cancelActiveFade");
  State.clearFadingSound(sound);
}

/**
 * Reserve fade ownership before native Sound.play() can synchronously expose
 * the sound to playlist sync hooks. Foundry reuses gainNode across playbacks,
 * so creating and priming it here keeps a fresh source silent from its first
 * audio quantum; the native play call is also given volume: 0 by its wrapper.
 *
 * @param {Sound} sound The Foundry Sound that is about to start.
 * @param {object} [options]
 * @param {number} [options.targetVol] Intended volume after the fade.
 * @param {number} [options.duration] Intended fade duration in milliseconds.
 * @returns {object|null} The provisional fade ownership token.
 */
export function reserveFadeIn(sound, { targetVol = 1, duration = 0 } = {}) {
  if (!sound) return null;

  const token = State.markSoundAsFading(sound, {
    type: "fade-in-start",
    duration: Math.max(0, Number(duration) || 0),
    targetVol: clampVolume(targetVol, 1),
  });
  if (!token) return null;

  try {
    ensureAudioContext();
    const context = sound.context;
    if (!sound.gainNode && typeof context?.createGain === "function") {
      sound.gainNode = context.createGain();
    }

    const gain = sound.gain ?? sound.gainNode?.gain;
    if (gain && context) {
      cancelGainAutomation(gain, context, 0, "reserveFadeIn");
    }
  } catch (err) {
    // Keep ownership even if an unusual Sound implementation cannot be
    // pre-primed. Native play(volume: 0) remains the safe fallback, and the
    // real fade will either take ownership or release this token.
    debug(`[AF] Could not pre-prime startup gain:`, err?.message ?? err);
  }

  return token;
}

/**
 * Release a provisional fade token without disturbing a newer fade owner.
 * @param {Sound} sound
 * @param {object|null} token
 * @returns {boolean}
 */
export function releaseFadeInReservation(sound, token) {
  if (!sound || !token) return false;
  return State.clearFadingSound(sound, token);
}

/**
 * Fades a sound using the globally configured curve type.
 * Executed on the audio thread for precise, glitch-free fading.
 *
 * @param {Sound} sound The Foundry Sound object.
 * @param {object} options
 * @param {number} options.targetVol The final volume (0 to 1).
 * @param {number} options.duration The duration of the fade in milliseconds.
 * @param {number} [options.startVol] Explicit starting volume for the curve.
 * @param {object} [options.replaceToken] Provisional token this fade must own
 *   and atomically replace.
 * @param {string} [options.purpose] Recorded on the token; `STOP_FADE_PURPOSE`
 *   marks a fade that ends by stopping the media.
 * @returns {object|null} The fade ownership token, if a curve was scheduled.
 */
export function advancedFade(sound, {
  targetVol,
  duration,
  startVol: requestedStartVol,
  replaceToken = null,
  purpose = null,
} = {}) {
  if (replaceToken && !State.isCurrentFadeToken(sound, replaceToken)) return null;
  ensureAudioContext();
  if (!sound?.gain) return null;
  targetVol = clampVolume(targetVol, 1);
  if (!Number.isFinite(duration) || duration <= 0) {
    const gain = sound.gain;
    const context = sound.context;
    cancelGainAutomation(gain, context, targetVol, "advancedFade immediate");
    if (replaceToken) State.clearFadingSound(sound, replaceToken);
    else State.clearFadingSound(sound);
    sound.volume = targetVol;
    return null;
  }

  const gain = sound.gain;
  const context = sound.context;
  const now = context.currentTime;

  // Read current value and handle potential NaN from interrupted curves.
  let startVol = Number(requestedStartVol);
  if (!Number.isFinite(startVol)) startVol = gain.value;
  if (!Number.isFinite(startVol)) {
    // Fallback: use the Sound's volume property or target as starting point
    startVol = clampVolume(sound.volume, targetVol);
    debug(`[AF] Recovered from NaN gain.value, using fallback: ${startVol}`);
  }
  startVol = clampVolume(startVol, targetVol);

  // Cancel any existing scheduled values. A provisional startup token is
  // replaced without an unowned window, so sync/volume hooks stay blocked.
  cancelGainAutomation(gain, context, startVol, "advancedFade");
  if (replaceToken) {
    if (!State.isCurrentFadeToken(sound, replaceToken)) return null;
  } else {
    State.clearFadingSound(sound);
  }

  const durationSec = duration / 1000;

  // Calculate dynamic resolution based on fade duration
  const resolution = calculateResolution(duration);

  // Determine fade direction and resolve the appropriate curve type
  const direction = targetVol >= startVol ? "in" : "out";
  const curveType = getFadeCurveType(direction);
  const curve = generateFadeCurve(startVol, targetVol, resolution, curveType);
  const fadeMetadata = {
    type: `fade-${direction}`,
    duration,
    targetVol,
    curveType,
    ...(purpose ? { purpose } : {}),
  };
  const token = replaceToken
    ? State.replaceFade(sound, replaceToken, fadeMetadata)
    : State.startFade(sound, fadeMetadata);
  if (!token) return null;

  debug(`[AF] Fade-${direction} (${curveType}): ${startVol.toFixed(3)} → ${targetVol.toFixed(3)} over ${duration}ms (${resolution} samples)`);

  // Schedule on the audio thread (slight offset to avoid collision with setValueAtTime)
  try {
    scheduleGainCurve(gain, context, curve, now + 0.001, durationSec, `fade-${direction}`);
  } catch (err) {
    State.clearFadingSound(sound, token);
    try {
      cancelGainAutomation(gain, context, targetVol, "advancedFade fallback");
      sound.volume = targetVol;
    } catch (_) {
      // Preserve the original scheduling error for the caller.
    }
    throw err;
  }
  clearFadeTokenAfter(sound, token, duration);
  return token;
}

/**
 * Fades a sound to 0 using the configured fade-out curve, then stops it.
 * @param {Sound} sound
 * @param {number} ms Fade duration in milliseconds (default 500ms).
 * @param {object} [options]
 * @param {string} [options.purpose] Token purpose; a Stop passes
 *   `STOP_FADE_PURPOSE` so the other Stop paths leave the media to this fade.
 * @returns {Promise<void>}
 */
export async function fadeOutAndStop(sound, ms = 500, { purpose = null } = {}) {
  // Media that is already stopping or stopped keeps its gain node for replay;
  // adding a curve after stop can crash Electron's audio thread when that node
  // is reused.
  if (!sound?.playing) return;

  const token = advancedFade(sound, { targetVol: 0, duration: ms, purpose });

  try {
    await AudioTimeout.wait(ms, audioTimerOptions(sound));
  } catch (err) {
    debug("[AF] Fade timer failed; stopping through the safe fallback.", err?.message ?? err);
  }

  if (!token || State.isCurrentFadeToken(sound, token)) {
    try {
      await safeStop(sound, "fadeOutAndStop completion");
    } finally {
      State.clearFadingSound(sound, token);
    }
  }
}

/**
 * Performs an equal-power crossfade between two sounds.
 * Uses sine/cosine curves to maintain constant perceived power during transition.
 * This is the correct approach for crossfades (different from regular fades).
 *
 * @param {Sound} soundOut The sound to fade out.
 * @param {Sound} soundIn The sound to fade in.
 * @param {number} duration The duration of the crossfade in milliseconds.
 * @param {object} [options] Optional configuration.
 * @param {number} [options.targetVolIn=1] Target volume for the incoming sound.
 *   Callers resolve it from the document; `Sound#_manager` is core's
 *   PointSoundSource slot and carries no volume.
 * @param {number} [options.startVolIn=0] Gain the incoming sound already has. A
 *   track handed back from a transition it was fading out of rises from this
 *   level along the same sine shape instead of from silence.
 */
export function equalPowerCrossfade(soundOut, soundIn, duration, { targetVolIn: explicitTargetVolIn, startVolIn = 0 } = {}) {
  ensureAudioContext();
  debug(`[AF] Starting equal-power crossfade over ${duration}ms.`);
  if (!soundOut || !soundIn) return;

  const resolvedTargetVolIn = (typeof explicitTargetVolIn === 'number') ? explicitTargetVolIn : 1.0;
  const safeTargetVolIn = clampVolume(resolvedTargetVolIn, 1);
  const safeStartVolIn = clampVolume(startVolIn, 0);

  if (!Number.isFinite(duration) || duration <= 0) {
    cancelActiveFade(soundOut);
    cancelActiveFade(soundIn);
    soundOut.volume = 0;
    soundIn.volume = safeTargetVolIn;
    return null;
  }

  cancelActiveFade(soundOut);
  cancelActiveFade(soundIn);

  const gainOut = soundOut.gain;
  const gainIn = soundIn.gain;
  const contextOut = soundOut.context;
  const contextIn = soundIn.context;

  // Defensive check: verify gain nodes and contexts exist
  if (!gainOut || !gainIn || !contextOut || !contextIn) {
    debug(`[AF] Missing gain nodes or audio contexts. Aborting crossfade.`);
    return;
  }

  let startVolOut = gainOut.value;
  if (!Number.isFinite(startVolOut)) {
    startVolOut = clampVolume(soundOut.volume, 1);
    debug(`[AF] Recovered from NaN outgoing gain.value, using fallback: ${startVolOut}`);
  }
  startVolOut = clampVolume(startVolOut, 1);
  const targetVolIn = safeTargetVolIn;

  const durationSec = duration / 1000;

  // Calculate dynamic resolution based on crossfade duration
  const resolution = calculateResolution(duration);

  // Equal-power crossfade curves using trigonometric functions
  // These maintain constant perceived power: cos²(θ) + sin²(θ) = 1
  const curveOut = new Float32Array(resolution);
  const curveIn = new Float32Array(resolution);

  for (let i = 0; i < resolution; i++) {
    const progress = i / (resolution - 1);
    curveOut[i] = startVolOut * Math.cos(progress * 0.5 * Math.PI);
    curveIn[i] = safeStartVolIn + (targetVolIn - safeStartVolIn) * Math.sin(progress * 0.5 * Math.PI);
  }

  debug(`[AF] Crossfade: ${resolution} samples over ${duration}ms, targetVolIn=${targetVolIn.toFixed(3)}, startVolIn=${safeStartVolIn.toFixed(3)}`);

  cancelGainAutomation(gainOut, contextOut, startVolOut, "crossfade-out");
  cancelGainAutomation(gainIn, contextIn, safeStartVolIn, "crossfade-in");
  State.clearFadingSound(soundOut);
  State.clearFadingSound(soundIn);

  // Establish known starting values before scheduling curves (Web Audio API spec requirement).
  // The curve starts a tick later so Firefox never sees a new event inside an active curve.
  const outStartTime = contextOut.currentTime + 0.001;
  const inStartTime = contextIn.currentTime + 0.001;
  const outToken = State.startFade(soundOut, {
    type: "crossfade-out",
    duration,
    targetVol: 0,
  });
  const inToken = State.startFade(soundIn, {
    type: "crossfade-in",
    duration,
    targetVol: targetVolIn,
  });

  scheduleGainCurve(gainOut, contextOut, curveOut, outStartTime, durationSec, "crossfade-out");
  scheduleGainCurve(gainIn, contextIn, curveIn, inStartTime, durationSec, "crossfade-in");
  clearFadeTokenAfter(soundOut, outToken, duration, 500);
  clearFadeTokenAfter(soundIn, inToken, duration, 500);
  return { outToken, inToken };
}

/**
 * Schedules an end-of-track fade-out for a sound using the playlist's default fade duration.
 * This is intended for modes (like Sequential) where Crossfade and Looping are not active.
 * @param {PlaylistSound} ps The sound document for which to schedule a fade.
 */
export function scheduleEndOfTrackFade(ps) {
  const playlist = ps.parent;
  const sound = ps.sound;

  if (!playlist || !sound || !sound.playing || ps.playing !== true) return;
  if (State.isPlaylistStopping(playlist) || State.isPlaylistCrossfading(playlist)) return;

  // Don't schedule end-of-track fade for sounds set to loop natively.
  // The loop would restart the sound mid-fade, causing gain.value to become NaN.
  if (ps.repeat) {
    debug(
      `[Fade] Skipping end-of-track fade for "${ps.name}" - sound is set to repeat.`
    );
    return;
  }

  // The playlist fade, capped to half the track like Foundry's own fade-out.
  const fadeMs = Flags.getEffectiveFadeDuration(playlist.fade, ps);
  if (fadeMs <= 0) return;

  const duration = sound.duration;
  if (!Number.isFinite(duration) || duration <= 0) return;

  const fadeStartTime = Math.max(0, duration - fadeMs / 1000);
  const currentTime = sound.currentTime ?? 0;

  // Don't schedule if we're already past the fade point.
  if (currentTime >= fadeStartTime) return;

  const existing = State.getEndOfTrackFade(ps);
  if (existing) {
    existing.cancel?.();
    State.clearEndOfTrackFade(ps);
  }

  const timer = scheduleAtPlaybackTime(sound, fadeStartTime, () => {
    // Only the timer that still owns this track may fade it.
    if (State.getEndOfTrackFade(ps) !== timer || !sound.playing || ps.playing !== true) return;

    State.clearEndOfTrackFade(ps);
    debug(`[Fade] Starting end-of-track configured fade-out for "${ps.name}"`);
    advancedFade(sound, { targetVol: 0, duration: fadeMs });
  });

  State.setEndOfTrackFade(ps, timer);
  debug(
    `[Fade] Scheduling end-of-track fade at ${fadeStartTime.toFixed(2)}s for "${ps.name
    }"`
  );
}
