/**
 * @file core-helpers.js
 * @description Foundry-independent helpers shared by runtime code and Node regression tests.
 */

/**
 * Normalize a finite, non-negative number while preserving an explicit zero.
 * @param {unknown} value
 * @param {number} [fallback=0]
 * @returns {number}
 */
export function normalizeNonNegativeNumber(value, fallback = 0) {
  const number = Number(value);
  if (Number.isFinite(number)) return Math.max(0, number);

  const safeFallback = Number(fallback);
  return Number.isFinite(safeFallback) ? Math.max(0, safeFallback) : 0;
}

/**
 * Return the player's directory after Foundry has collected Currently Playing.
 * Never edit the collection tree or the shared sound contexts. Retain entries
 * without native ownership data and folders that were already empty.
 */
export function filterPlaylistDirectory(node) {
  if (!Array.isArray(node?.entries) || !Array.isArray(node.children)) return node;
  const entries = node.entries.filter(entry => entry.isOwner !== false);
  const children = [];
  for (const child of node.children) {
    const filtered = filterPlaylistDirectory(child);
    if (filtered === child || filtered.entries.length || filtered.children.length) children.push(filtered);
  }
  if (entries.length === node.entries.length && children.every((child, i) => child === node.children[i])
      && children.length === node.children.length) return node;
  return { ...node, entries, children };
}

/**
 * Format seconds as MM:SS or MM:SS.mmm after rounding the complete value.
 * Rounding first ensures millisecond overflow carries into seconds/minutes.
 * @param {unknown} seconds
 * @param {boolean} [showMilliseconds=true]
 * @returns {string}
 */
export function formatTimeValue(seconds, showMilliseconds = true) {
  const numeric = Number(seconds);
  const safeSeconds = Number.isFinite(numeric) ? Math.max(0, numeric) : 0;

  if (showMilliseconds) {
    const totalMilliseconds = Math.round(safeSeconds * 1000);
    const minutes = Math.floor(totalMilliseconds / 60000);
    const secondsPart = Math.floor((totalMilliseconds % 60000) / 1000);
    const milliseconds = totalMilliseconds % 1000;
    return `${String(minutes).padStart(2, "0")}:${String(secondsPart).padStart(2, "0")}.${String(milliseconds).padStart(3, "0")}`;
  }

  const wholeSeconds = Math.floor(safeSeconds);
  const minutes = Math.floor(wholeSeconds / 60);
  const secondsPart = wholeSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(secondsPart).padStart(2, "0")}`;
}

/**
 * Select one deterministic active GM from any iterable of user-like objects.
 * @param {Iterable<object>|null|undefined} users
 * @returns {string|null}
 */
export function normalizePlaybackControllerPolicy(value) {
  const policy = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const id = (value) => typeof value === "string" && value.trim() ? value.trim() : null;
  return {
    preferredUserId: id(policy.preferredUserId),
    excludedUserIds: [...new Set((Array.isArray(policy.excludedUserIds) ? policy.excludedUserIds : [])
      .map(id).filter(Boolean))].sort(),
  };
}

/** Role numbers are Foundry's persisted roles; this helper has no Foundry globals. */
export function resolvePlaybackController(users, value) {
  const policy = normalizePlaybackControllerPolicy(value);
  const candidates = Array.from(users ?? []).filter((user) =>
    user?.isGM && user.active === true && user.id != null &&
    (user.role == null || Number(user.role) >= 3) &&
    !policy.excludedUserIds.includes(String(user.id))
  );
  const preferred = candidates.find(user => String(user.id) === policy.preferredUserId);
  if (preferred) return { userId: String(preferred.id), reason: "preferred" };
  const fullGms = candidates.filter(user => Number(user.role) >= 4);
  const pool = fullGms.length ? fullGms : candidates;
  const ids = pool.map(user => String(user.id)).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  return {
    userId: ids[0] ?? null,
    reason: !ids.length ? "no-eligible-controller" : fullGms.length ? "automatic-full-gm" : "automatic-assistant",
  };
}

export function selectPrimaryActiveGmId(users, policy) {
  return resolvePlaybackController(users, policy).userId;
}

/**
 * Create a small deterministic PRNG from any stable string-like seed.
 * This keeps client-local playlist ordering identical without consuming the
 * shared/global Math.random stream.
 * @param {unknown} seed
 * @returns {() => number} Values in the range [0, 1).
 */
export function createDeterministicRandom(seed) {
  const text = String(seed ?? "");
  let state = 2166136261;
  for (let index = 0; index < text.length; index++) {
    state ^= text.charCodeAt(index);
    state = Math.imul(state, 16777619);
  }
  state >>>= 0;

  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Decide whether Foundry's native _onEnd handler should run for an SoS mode.
 * Non-authority clients suppress feature-owned automatic document mutations.
 * @param {object} options
 * @param {boolean} [options.crossfade=false]
 * @param {boolean} [options.silence=false]
 * @param {unknown} [options.crossfadeMs=0]
 * @param {boolean} [options.crossfadeStarted=true]
 * @param {boolean} [options.silenceStarted=false]
 * @param {boolean} [options.isAuthority=false]
 * @returns {boolean}
 */
export function shouldUseNativeTrackCompletion({
  crossfade = false,
  silence = false,
  crossfadeMs = 0,
  crossfadeStarted = true,
  silenceStarted = false,
  isAuthority = false,
} = {}) {
  if (!crossfade && !silence) return true;
  if (!isAuthority) return false;
  if (crossfade) {
    return normalizeNonNegativeNumber(crossfadeMs, 0) <= 0 || !crossfadeStarted;
  }
  return !silenceStarted;
}

/**
 * Clamp a gain or slider position into the 0-1 range.
 * @param {unknown} value
 * @param {number} [fallback=1] Used when the value is not a finite number.
 * @returns {number}
 */
export function clampUnit(value, fallback = 1) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.min(1, number));
}

/**
 * The gain a set of duck holds resolves to: the lowest held level, or 1 when
 * nothing is held.
 * @param {Iterable<unknown>|null|undefined} levels Held gains, 0-1.
 * @returns {number}
 */
export function resolveDuckLevel(levels) {
  let lowest = 1;
  for (const level of levels ?? []) {
    const number = Number(level);
    if (Number.isFinite(number)) lowest = Math.min(lowest, Math.max(0, number));
  }
  return lowest;
}

/**
 * Clean the two Duck settings. A missing or unusable value falls back to its
 * default, so a broken setting can never silence the music.
 * @param {object} [values]
 * @param {unknown} [values.level] Slider position to hold the music at, 0-1.
 * @param {unknown} [values.fadeMs] Fade time in milliseconds.
 * @param {{level: number, fadeMs: number}} defaults
 * @returns {{level: number, fadeMs: number}}
 */
export function normalizeDuckSettings({ level, fadeMs } = {}, defaults = { level: 0.4, fadeMs: 500 }) {
  const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
  return {
    level: isNumber(level) ? Math.max(0, Math.min(1, level)) : defaults.level,
    fadeMs: isNumber(fadeMs) ? Math.max(0, Math.min(10000, fadeMs)) : defaults.fadeMs,
  };
}

/**
 * Value of a linear gain ramp at a moment on its audio clock. Used to restart
 * an interrupted ramp from where it actually is; an AudioParam's `value` does
 * not report mid-ramp levels in every browser.
 * @param {{from: number, to: number, startTime: number, endTime: number}|null|undefined} ramp
 * @param {number} now
 * @returns {number}
 */
export function rampValueAt(ramp, now) {
  if (!ramp) return 1;
  const { from, to, startTime, endTime } = ramp;
  if (!(endTime > startTime) || now >= endTime) return to;
  if (now <= startTime) return from;
  return from + (to - from) * ((now - startTime) / (endTime - startTime));
}

/**
 * Plan the one-time conversion of a playlist from volume normalization, where
 * every track was forced to one level, to a master Playlist Volume. The level
 * moves into Playlist Volume and the tracks go to full, so the playlist sounds
 * the same and its slider keeps its position and range.
 * @param {object} input
 * @param {boolean} input.enabled Whether normalization is on for the playlist.
 * @param {number} input.normalizedVolume The normalization slider position, 0-1.
 * @param {Array<{id: string, volume: number, isSilenceGap?: boolean, allowVolumeOverride?: boolean, normalizedVolumeOverride?: number|null}>} input.sounds
 * @param {(position: number) => number} input.toGain Foundry's slider curve.
 * @returns {{playlistVolume: number, newTrackVolume: number, sounds: Array<{id: string, volume: number}>}|null}
 *   Null when the playlist does not use normalization.
 */
export function planVolumeMigration({ enabled, normalizedVolume, sounds, toGain } = {}) {
  if (enabled !== true) return null;

  const position = clampUnit(normalizedVolume, 0.5);
  const level = clampUnit(toGain(position), 1);
  const planned = [];
  for (const sound of sounds ?? []) {
    // A track that ignores the playlist level keeps its own volume and flag.
    if (!sound?.id || sound.isSilenceGap || sound.allowVolumeOverride) continue;

    // A GM edit made under normalization held until the playlist level changed.
    const snapshot = sound.normalizedVolumeOverride;
    const hasOwnLevel = snapshot !== null && snapshot !== undefined &&
      Number.isFinite(Number(snapshot)) && Math.abs(Number(snapshot) - position) < 0.0001;
    const volume = hasOwnLevel && level > 0 ? clampUnit(Number(sound.volume) / level, 1) : 1;
    planned.push({ id: sound.id, volume });
  }
  return { playlistVolume: position, newTrackVolume: 1, sounds: planned };
}

/**
 * Translate playlist configuration written for volume normalization, which
 * Playlist Volume replaced. `normalizedVolume` becomes `playlistVolume`, unless
 * the caller also gave `playlistVolume`, and the on/off key is dropped: the
 * level always applies now. A playlist not yet converted keeps its legacy keys.
 * @param {object} updates Playlist configuration keys to write.
 * @param {object} [options]
 * @param {boolean} [options.legacy=false] Whether the playlist is still on normalization.
 * @returns {object} A new object; `updates` is not changed.
 */
export function mapLegacyVolumeConfig(updates, { legacy = false } = {}) {
  const mapped = { ...updates };
  if (legacy) return mapped;

  if (Object.prototype.hasOwnProperty.call(mapped, "normalizedVolume")) {
    if (!Object.prototype.hasOwnProperty.call(mapped, "playlistVolume")) {
      mapped.playlistVolume = mapped.normalizedVolume;
    }
    delete mapped.normalizedVolume;
  }
  delete mapped.volumeNormalizationEnabled;
  return mapped;
}

/**
 * A slider position as the percent shown beside a volume slider.
 * @param {unknown} position 0-1.
 * @returns {string} For example "40%".
 */
export function formatVolumePercent(position) {
  return `${Math.round(clampUnit(position, 0) * 100)}%`;
}

/**
 * Enumerate an API object's own properties and prototype methods.
 * @param {object|null|undefined} api
 * @returns {string[]}
 */
export function getPublicApiKeys(api) {
  if (!api || (typeof api !== "object" && typeof api !== "function")) return [];

  const keys = new Set(Object.keys(api));
  let prototype = Object.getPrototypeOf(api);
  while (prototype && prototype !== Object.prototype) {
    for (const key of Object.getOwnPropertyNames(prototype)) {
      if (key !== "constructor") keys.add(key);
    }
    prototype = Object.getPrototypeOf(prototype);
  }
  return Array.from(keys).sort();
}
