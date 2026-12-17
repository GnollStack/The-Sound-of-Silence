/**
 * @file currently-playing.js
 * @description Manages the overhauled "Currently Playing" section of the playlist sidebar.
 * Replaces Foundry's default playing.hbs and sound-partial.hbs with custom templates,
 * enriches the render context with module state (loops, normalization, crossfade),
 * and handles module-specific event delegation.
 */
import { MODULE_ID, SEGMENT_COLORS, debug, toSec, debounceByKey } from "./utils.js";
import { Flags } from "./flag-service.js";
import { PlaybackClock } from "./playback-clock.js";
import { State } from "./state-manager.js";
import { findSoundById } from "./sound-cache.js";
import { setRangePickerValueSilently } from "./personal-audio-mix.js";
import { Mixer } from "./volume/mixer.js";
import {
    breakLoopWithin,
    nextSegmentWithin,
    previousSegmentWithin,
    disableAllLoopsWithin,
} from "./internal-loop.js";
import { Integrations } from "./integrations.js";

// =========================================================================
// Double-click protection (survives DOM re-renders)
// =========================================================================
const _disabledActions = new Set();
const _timestampProxyWarnings = new Set();
const LOOP_SEGMENT_LABEL_MAX_LENGTH = 48;
let _playlistScrollPreservationRegistered = false;
let _currentlyPlayingTicker = null;
const CURRENTLY_PLAYING_TICK_MS = 500;
const _playlistDirectoryScrollMemory = new WeakMap();
const PLAYLIST_SCROLL_TARGETS = Object.freeze({
    root: ":scope",
    directoryPart: '[data-application-part="directory"]',
    directoryList: ".directory-list",
    currentlyPlaying: ".currently-playing",
    playingList: ".currently-playing .playlist-sounds.plain",
});

const SOUNDSCAPE_MODE_ICON = { icon: "fa-solid fa-dice-d20", label: "Soundscape" };

function _getScrollElement(root, selector) {
    if (!root) return null;
    if (selector === ":scope") return root;
    return root.querySelector?.(selector) ?? null;
}

function _readScrollPosition(root, selector) {
    const element = _getScrollElement(root, selector);
    if (!element) return null;
    return {
        scrollTop: element.scrollTop,
        scrollLeft: element.scrollLeft,
        scrollHeight: element.scrollHeight,
        scrollWidth: element.scrollWidth,
        clientHeight: element.clientHeight,
        clientWidth: element.clientWidth,
    };
}

function _capturePlaylistScrollPositions(appOrElement) {
    const element = appOrElement?.element ?? appOrElement;
    if (!element) return null;

    const targets = {};
    for (const [key, selector] of Object.entries(PLAYLIST_SCROLL_TARGETS)) {
        targets[key] = _readScrollPosition(element, selector);
    }

    return {
        appId: appOrElement?.id ?? element.id ?? null,
        capturedAt: Date.now(),
        targets,
    };
}

function _rememberPlaylistDirectoryScroll(app) {
    const snapshot = _capturePlaylistScrollPositions(app);
    if (!snapshot) return null;
    // Always overwrite: a list scrolled back to the top must not keep an older,
    // deeper position that a later part swap would restore.
    _playlistDirectoryScrollMemory.set(app, snapshot);
    return snapshot;
}

function _restoreScrollTarget(root, selector, saved) {
    const element = _getScrollElement(root, selector);
    if (!element || !saved) return false;

    const maxTop = Math.max(0, element.scrollHeight - element.clientHeight);
    const maxLeft = Math.max(0, element.scrollWidth - element.clientWidth);
    const nextTop = Math.max(0, Math.min(saved.scrollTop ?? 0, maxTop));
    const nextLeft = Math.max(0, Math.min(saved.scrollLeft ?? 0, maxLeft));
    const beforeTop = element.scrollTop;
    const beforeLeft = element.scrollLeft;

    element.scrollTop = nextTop;
    element.scrollLeft = nextLeft;

    return element.scrollTop !== beforeTop ||
        element.scrollLeft !== beforeLeft ||
        (beforeTop !== nextTop || beforeLeft !== nextLeft);
}

function _restorePlaylistDirectoryScroll(app, label) {
    const snapshot = _playlistDirectoryScrollMemory.get(app);
    const element = app?.element;
    if (!snapshot || !element) return false;

    let changed = false;
    for (const [key, selector] of Object.entries(PLAYLIST_SCROLL_TARGETS)) {
        changed = _restoreScrollTarget(element, selector, snapshot.targets[key]) || changed;
    }
    return changed;
}

function _schedulePlaylistDirectoryScrollRestore(app, label) {
    if (!app || !_playlistDirectoryScrollMemory.has(app)) return;
    _restorePlaylistDirectoryScroll(app, label);
    globalThis.queueMicrotask?.(() => _restorePlaylistDirectoryScroll(app, `${label}:microtask`));
    globalThis.requestAnimationFrame?.(() => _restorePlaylistDirectoryScroll(app, `${label}:raf`));
}

function _clampPercent(value) {
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(100, value));
}

function _finiteDuration(value) {
    const duration = Number(value);
    return Number.isFinite(duration) && duration > 0 ? duration : null;
}

function _roundDebugNumber(value, digits = 3) {
    const number = Number(value);
    if (!Number.isFinite(number)) return null;
    const multiplier = 10 ** digits;
    return Math.round(number * multiplier) / multiplier;
}

function _getDocumentPlaybackDurationInfo(ps) {
    const candidates = [
        ["ps.duration", ps?.duration],
        ["ps._source.duration", ps?._source?.duration],
        ["ps.system.duration", ps?.system?.duration],
        ["ps.flags.core.duration", ps?.flags?.core?.duration],
        [`ps.flags.${MODULE_ID}.duration`, ps?.flags?.[MODULE_ID]?.duration],
    ];
    for (const [source, candidate] of candidates) {
        const duration = _finiteDuration(candidate);
        if (duration) return { duration, source };
    }
    return { duration: null, source: "none" };
}

function _getPlaybackDurationInfo(ps, media) {
    const documentInfo = _getDocumentPlaybackDurationInfo(ps);
    const documentDuration = documentInfo.duration;
    const mediaDuration = _finiteDuration(media?.duration);
    const mediaSource = media ? "media.duration" : "none";

    // Foundry may expose a truncated document duration before the live audio
    // element reports its fractional duration. Treat sub-second differences as
    // the same length so the displayed total does not bounce by one second.
    if (documentDuration && mediaDuration && Math.abs(documentDuration - mediaDuration) < 1) {
        return {
            duration: documentDuration,
            source: "document-stable-subsecond",
            documentDuration,
            documentSource: documentInfo.source,
            mediaDuration,
            mediaSource,
            durationDelta: mediaDuration - documentDuration,
        };
    }

    if (mediaDuration) {
        return {
            duration: mediaDuration,
            source: "media",
            documentDuration,
            documentSource: documentInfo.source,
            mediaDuration,
            mediaSource,
            durationDelta: documentDuration ? mediaDuration - documentDuration : null,
        };
    }

    if (documentDuration) {
        return {
            duration: documentDuration,
            source: "document",
            documentDuration,
            documentSource: documentInfo.source,
            mediaDuration: null,
            mediaSource,
            durationDelta: null,
        };
    }

    return {
        duration: 0,
        source: "none",
        documentDuration: null,
        documentSource: documentInfo.source,
        mediaDuration: null,
        mediaSource,
        durationDelta: null,
    };
}

function _getMediaPlaybackPosition(ps, media, fallbackCurrentTime = null, source = "media") {
    const durationInfo = _getPlaybackDurationInfo(ps, media);
    const duration = durationInfo.duration;
    const hasDuration = duration > 0;

    const liveTime = Number(media?.currentTime);
    const pausedTime = Number(ps?.pausedTime);
    const fallbackTime = fallbackCurrentTime == null
        ? NaN
        : Number(fallbackCurrentTime);
    const timeSource = Number.isFinite(fallbackTime)
        ? `${source}-fallback`
        : (ps?.playing && Number.isFinite(liveTime) ? `${source}-live` : "pausedTime");
    const rawTime = Number.isFinite(fallbackTime)
        ? fallbackTime
        : (ps?.playing && Number.isFinite(liveTime) ? liveTime : pausedTime);
    const currentTime = Number.isFinite(rawTime)
        ? rawTime
        : (Number.isFinite(liveTime) ? liveTime : 0);

    return {
        currentTime: Math.max(0, currentTime),
        duration: hasDuration ? duration : 0,
        progressPct: hasDuration ? _clampPercent((currentTime / duration) * 100) : 0,
        source: timeSource,
        durationSource: durationInfo.source,
        documentDuration: durationInfo.documentDuration,
        documentDurationSource: durationInfo.documentSource,
        mediaDuration: durationInfo.mediaDuration,
        mediaDurationSource: durationInfo.mediaSource,
        durationDelta: durationInfo.durationDelta,
        liveTime: Number.isFinite(liveTime) ? liveTime : null,
        pausedTime: Number.isFinite(pausedTime) ? pausedTime : null,
        fallbackTime: Number.isFinite(fallbackTime) ? fallbackTime : null,
    };
}

function _getSegmentStartSeconds(segment) {
    const direct = Number(segment?.startSec);
    if (Number.isFinite(direct) && direct > 0) return direct;

    const parsed = toSec(segment?.start);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function _getLoopStartupFallbackTime(ps, looper, liveTime) {
    // A paused track shows its paused position; the skip-intro startup
    // fallback applies only while the track is actually playing.
    if (ps?.playing !== true) return null;
    const loopConfig = looper?.config ?? Flags.getLoopConfig(ps);
    if (!loopConfig?.enabled || !loopConfig?.active || loopConfig.startFromBeginning) return null;

    const segment = looper?.activeLoopSegment ?? loopConfig.segments?.[0];
    const segmentStart = _getSegmentStartSeconds(segment);
    if (!segmentStart) return null;

    // During skip-intro startup, Foundry briefly reports the original play()
    // position near zero before LoopingSound swaps in the offset sound.
    if (!Number.isFinite(liveTime) || liveTime + 0.75 < segmentStart) {
        return segmentStart;
    }
    return null;
}

function _getSoundPlaybackPosition(ps) {
    const looper = State.getActiveLooper(ps);
    if (looper && !looper.isDestroyed) {
        const media = looper.activeSound ?? ps?.sound;
        const liveTime = Number(media?.currentTime);
        const fallbackTime = _getLoopStartupFallbackTime(ps, looper, liveTime);
        return _getMediaPlaybackPosition(ps, media, fallbackTime, "looper");
    }

    const loopConfig = Flags.getLoopConfig(ps);
    if (loopConfig?.enabled && loopConfig?.active && !loopConfig.startFromBeginning) {
        const media = ps?.sound;
        const liveTime = Number(media?.currentTime);
        const fallbackTime = _getLoopStartupFallbackTime(ps, { config: loopConfig }, liveTime);
        return _getMediaPlaybackPosition(ps, media, fallbackTime, "loop-config");
    }

    const clockPosition = PlaybackClock.resolvePosition(ps);
    if (clockPosition) {
        const durationInfo = _getPlaybackDurationInfo(ps, ps?.sound);
        const liveTime = Number(ps?.sound?.currentTime);
        const pausedTime = Number(ps?.pausedTime);
        return {
            currentTime: Math.max(0, clockPosition.currentTime),
            duration: clockPosition.duration,
            progressPct: clockPosition.progressPct,
            source: "playback-clock",
            durationSource: "playback-clock",
            documentDuration: durationInfo.documentDuration,
            documentDurationSource: durationInfo.documentSource,
            mediaDuration: durationInfo.mediaDuration,
            mediaDurationSource: durationInfo.mediaSource,
            durationDelta: durationInfo.durationDelta,
            clockDuration: clockPosition.duration,
            liveTime: Number.isFinite(liveTime) ? liveTime : null,
            pausedTime: Number.isFinite(pausedTime) ? pausedTime : null,
            fallbackTime: null,
        };
    }

    return _getMediaPlaybackPosition(ps, ps?.sound);
}

function _getSoundProgressPct(ps) {
    return _getSoundPlaybackPosition(ps).progressPct;
}

function _getLoopSegmentBoundarySeconds(segment, numericKey, textKey) {
    const direct = Number(segment?.[numericKey]);
    if (Number.isFinite(direct) && direct >= 0) return direct;

    const parsed = toSec(segment?.[textKey]);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function _getLoopSegmentLabel(segment, index = 0) {
    const safeIndex = Number(index);
    const fallback = `Loop Segment ${Number.isFinite(safeIndex) && safeIndex >= 0 ? safeIndex + 1 : 1}`;
    const text = String(segment?.label ?? "")
        .replace(/<[^>]*>/g, " ")
        .replace(/[<>]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, LOOP_SEGMENT_LABEL_MAX_LENGTH)
        .trim();
    return text || fallback;
}

function _isSameLoopSegment(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    if (a.start != null && b.start != null && a.start === b.start) return true;

    const aStart = _getLoopSegmentBoundarySeconds(a, "startSec", "start");
    const bStart = _getLoopSegmentBoundarySeconds(b, "startSec", "start");
    const aEnd = _getLoopSegmentBoundarySeconds(a, "endSec", "end");
    const bEnd = _getLoopSegmentBoundarySeconds(b, "endSec", "end");
    return aStart != null && bStart != null && aStart === bStart && aEnd === bEnd;
}

function _getCurrentLoopSegmentIndex(segments, looper, currentTime) {
    if (!Array.isArray(segments) || !segments.length) return null;

    const activeSegment = looper?.activeLoopSegment;
    if (activeSegment) {
        const activeIndex = segments.findIndex((segment) => _isSameLoopSegment(segment, activeSegment));
        if (activeIndex >= 0) return activeIndex;
    }

    const time = Number(currentTime);
    if (!Number.isFinite(time)) return 0;

    const containingIndex = segments.findIndex((segment) => {
        const start = _getLoopSegmentBoundarySeconds(segment, "startSec", "start");
        const end = _getLoopSegmentBoundarySeconds(segment, "endSec", "end");
        if (start == null || end == null || end <= start) return false;
        return time >= start && time <= end;
    });
    if (containingIndex >= 0) return containingIndex;

    const nextIndex = segments.findIndex((segment) => {
        const start = _getLoopSegmentBoundarySeconds(segment, "startSec", "start");
        return start != null && start > time;
    });
    if (nextIndex >= 0) return nextIndex;

    return segments.length - 1;
}

function _getLoopTimelineDuration(segments, playbackPosition) {
    const playbackDuration = Number(playbackPosition?.duration);
    if (Number.isFinite(playbackDuration) && playbackDuration > 0) return playbackDuration;

    let maxEnd = 0;
    for (const segment of segments ?? []) {
        const end = _getLoopSegmentBoundarySeconds(segment, "endSec", "end");
        if (end != null && end > maxEnd) maxEnd = end;
    }
    return maxEnd > 0 ? maxEnd : null;
}

function _buildCurrentlyPlayingLoopUi(loopConfig, looper, playbackPosition) {
    const segments = Array.isArray(loopConfig?.segments) ? loopConfig.segments : [];
    const hasLiveLooper = !!looper && !looper.isDestroyed;
    const loopControlsVisible = !!(
        loopConfig?.enabled &&
        loopConfig?.active &&
        segments.length &&
        hasLiveLooper &&
        !looper.loopingDisabled
    );
    const timelineDuration = _getLoopTimelineDuration(segments, playbackPosition);
    const showSegmentedProgress = !!(loopControlsVisible && timelineDuration);

    const canUseLoopMenu = hasLiveLooper && !looper.isCrossfading && !looper.loopingDisabled;
    const hasActiveSegment = looper?.activeLoopSegment?.start != null;
    const currentIndex = loopControlsVisible
        ? _getCurrentLoopSegmentIndex(segments, looper, playbackPosition?.currentTime)
        : null;
    const currentSegment = currentIndex == null ? null : segments[currentIndex];
    const currentTime = Number(playbackPosition?.currentTime);
    const trackProgressPct = _clampPercent(Number(playbackPosition?.progressPct)).toFixed(2);

    return {
        showLoopControls: loopControlsVisible,
        showSegmentedProgress,
        showSegBand: loopControlsVisible,
        loopCurrentSegIdx1: currentIndex == null ? 0 : currentIndex + 1,
        loopTotalSegments: segments.length,
        loopCurrentSegmentLabel: currentSegment ? _getLoopSegmentLabel(currentSegment, currentIndex) : "",
        loopTrackProgressPct: trackProgressPct,
        loopSegments: showSegmentedProgress
            ? segments.map((segment, index) => {
                const start = _getLoopSegmentBoundarySeconds(segment, "startSec", "start") ?? 0;
                const end = _getLoopSegmentBoundarySeconds(segment, "endSec", "end");
                const duration = end != null && end > start ? end - start : null;
                const isCurrent = index === currentIndex;
                const isPast = currentIndex != null && index < currentIndex;
                const startPct = _clampPercent((start / timelineDuration) * 100);
                const endPct = duration
                    ? _clampPercent((end / timelineDuration) * 100)
                    : startPct;
                const color = SEGMENT_COLORS[index % SEGMENT_COLORS.length] ?? "#ee9b3a";
                const label = _getLoopSegmentLabel(segment, index);
                const fillPct = isPast
                    ? 100
                    : (isCurrent && duration && Number.isFinite(currentTime)
                        ? _clampPercent(((currentTime - start) / duration) * 100)
                        : 0);
                return {
                    label,
                    tooltip: `${label}: ${_formatCurrentlyPlayingTime(start)} - ${end != null ? _formatCurrentlyPlayingTime(end) : "--:--"}`,
                    isCurrent,
                    isPast,
                    color,
                    softColor: `${color}55`,
                    fillColor: `${color}cc`,
                    startPct: startPct.toFixed(2),
                    widthPct: Math.max(0, endPct - startPct).toFixed(2),
                    fillPct: fillPct.toFixed(2),
                };
            })
            : [],
        canSkipPrev: canUseLoopMenu && looper?.getSkippableSegmentIndex?.(-1) != null,
        canSkipNext: canUseLoopMenu && looper?.getSkippableSegmentIndex?.(1) != null,
        canBreakLoop: canUseLoopMenu && hasActiveSegment,
        canDisableLoops: hasLiveLooper && !looper.loopingDisabled,
    };
}

function _normalizeCurrentlyPlayingControls(soundCtx, ps) {
    if (!soundCtx || !ps) return;

    if (Flags.getSoundFlag(ps, "isSilenceGap")) {
        if (soundCtx.pause) {
            soundCtx.pause = {
                ...soundCtx.pause,
                icon: "fa-solid fa-pause",
                paused: ps.playing !== true,
                disabled: true,
            };
        }
        if (soundCtx.play) soundCtx.play = { ...soundCtx.play, disabled: true };
        return;
    }

    if (ps.playing && soundCtx.pause) {
        soundCtx.pause = {
            ...soundCtx.pause,
            icon: "fa-solid fa-pause",
            paused: false,
        };
    }

    if (!ps.playing && Number.isFinite(Number(ps.pausedTime)) && soundCtx.play) {
        soundCtx.play = {
            ...soundCtx.play,
            icon: "fa-solid fa-play",
        };
        if (soundCtx.pause) {
            soundCtx.pause = {
                ...soundCtx.pause,
                paused: true,
            };
        }
    }
}

function _getRowTimestampDebug(row) {
    if (!row?.querySelector) return null;
    return {
        current: row.querySelector(".sound-timer .sos-current")?.textContent?.trim() ?? null,
        duration: row.querySelector(".sound-timer .sos-duration")?.textContent?.trim() ?? null,
        nativeCurrent: row.querySelector(".sos-native-timestamp-proxy .current")?.textContent?.trim() ?? null,
        nativeDuration: row.querySelector(".sos-native-timestamp-proxy .duration")?.textContent?.trim() ?? null,
        progressWidth: row.querySelector(".sos-progress-fill")?.style?.width ?? null,
    };
}

function _getLoopTimestampDebug(ps) {
    const looper = State.getActiveLooper(ps);
    const loopConfig = looper?.config ?? Flags.getLoopConfig(ps);
    const segment = looper?.activeLoopSegment ?? loopConfig?.segments?.[0];
    const firstSegment = loopConfig?.segments?.[0];

    return {
        loopActive: !!(loopConfig?.enabled && loopConfig?.active),
        looperFound: !!looper,
        looperDestroyed: !!looper?.isDestroyed,
        looperSegment: segment?.start ?? null,
        startFromBeginning: loopConfig?.startFromBeginning ?? null,
        firstSegmentStart: firstSegment?.start ?? null,
        firstSegmentStartSec: _getSegmentStartSeconds(firstSegment),
        activeSoundTime: _roundDebugNumber(looper?.activeSound?.currentTime),
        activeSoundDuration: _roundDebugNumber(looper?.activeSound?.duration),
    };
}

function _isTimestampDebugEnabled() {
    try {
        return Boolean(game.settings?.get(MODULE_ID, "debugCurrentlyPlayingTimestamps"));
    } catch (err) {
        return false;
    }
}

function _debugTimestamp(phase, ps, position = {}, row = null, extra = {}) {
    if (!_isTimestampDebugEnabled()) return;

    const rowState = _getRowTimestampDebug(row);
    const loopState = _getLoopTimestampDebug(ps);
    const media = ps?.sound;
    const data = {
        playlist: ps?.parent?.name ?? null,
        playing: ps?.playing ?? null,
        pausedTime: _roundDebugNumber(ps?.pausedTime),
        mediaTime: _roundDebugNumber(media?.currentTime),
        mediaDuration: _roundDebugNumber(media?.duration),
        currentTime: _roundDebugNumber(position.currentTime),
        duration: _roundDebugNumber(position.duration),
        progressPct: _roundDebugNumber(position.progressPct, 2),
        source: position.source ?? null,
        durationSource: position.durationSource ?? null,
        documentDuration: _roundDebugNumber(position.documentDuration),
        documentDurationSource: position.documentDurationSource ?? null,
        selectedMediaDuration: _roundDebugNumber(position.mediaDuration),
        mediaDurationSource: position.mediaDurationSource ?? null,
        durationDelta: _roundDebugNumber(position.durationDelta),
        clockDuration: _roundDebugNumber(position.clockDuration),
        liveTime: _roundDebugNumber(position.liveTime),
        fallbackTime: _roundDebugNumber(position.fallbackTime),
        rowCurrent: rowState?.current ?? null,
        rowDuration: rowState?.duration ?? null,
        nativeRowCurrent: rowState?.nativeCurrent ?? null,
        nativeRowDuration: rowState?.nativeDuration ?? null,
        rowProgressWidth: rowState?.progressWidth ?? null,
        ...loopState,
        ...extra,
    };

    const message =
        `[CurrentlyPlaying:Timestamp] ${phase} "${ps?.name ?? "unknown"}" ` +
        `source=${data.source ?? "n/a"} current=${data.currentTime ?? "null"} ` +
        `duration=${data.duration ?? "null"} durationSource=${data.durationSource ?? "n/a"} ` +
        `doc=${data.documentDuration ?? "null"} media=${data.selectedMediaDuration ?? "null"} ` +
        `delta=${data.durationDelta ?? "null"} row=${data.rowCurrent ?? "n/a"}/${data.rowDuration ?? "n/a"} ` +
        `native=${data.nativeRowCurrent ?? "n/a"}/${data.nativeRowDuration ?? "n/a"} ` +
        `looper=${data.looperFound} first=${data.firstSegmentStart ?? "n/a"} firstSec=${data.firstSegmentStartSec ?? "null"}`;

    try {
        console.log(
            `%c[${MODULE_ID}] DEBUG`,
            "color: orange; font-weight: normal",
            message,
            data
        );
    } catch (err) {
        console.log(`[${MODULE_ID}] DEBUG`, message, data);
    }
}

function _formatCurrentlyPlayingTime(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = String(total % 60).padStart(2, "0");

    if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${secs}`;
    return `${minutes}:${secs}`;
}

function _formatCurrentlyPlayingDuration(seconds) {
    const duration = Number(seconds);
    if (!Number.isFinite(duration) || duration <= 0) return "--:--";
    return _formatCurrentlyPlayingTime(duration);
}

function _formatFadeDuration(ms) {
    const value = Math.max(0, Math.round(Number(ms) || 0));
    return `${value}ms`;
}

function _getSoundFadeZones(playlist, ps, durationSeconds) {
    const durationMs = Number(durationSeconds) * 1000;
    const hasDuration = Number.isFinite(durationMs) && durationMs > 0;
    const fadeInMs = Math.max(0, Number(Flags.getPlaylistFlag(playlist, "fadeIn") ?? 0) || 0);
    const fadeOutMs = Math.max(0, Number(playlist?.fade ?? 0) || 0);

    const fadeInPct = hasDuration ? _clampPercent((fadeInMs / durationMs) * 100) : 0;
    const fadeOutPct = hasDuration ? _clampPercent((fadeOutMs / durationMs) * 100) : 0;
    const showFadeInZone = hasDuration && fadeInMs > 0 && fadeInPct > 0;
    const showFadeOutZone = hasDuration && fadeOutMs > 0 && fadeOutPct > 0 && !ps?.repeat;

    return {
        showFadeInZone,
        showFadeOutZone,
        fadeInPct: fadeInPct.toFixed(2),
        fadeOutPct: fadeOutPct.toFixed(2),
        fadeOutStartPct: (100 - fadeOutPct).toFixed(2),
        fadeInLabel: showFadeInZone ? `Fade In: ${_formatFadeDuration(fadeInMs)}` : "",
        fadeOutLabel: showFadeOutZone ? `Fade Out: ${_formatFadeDuration(fadeOutMs)}` : "",
    };
}

function _getSoundscapeProceduralStatus(playlist, ps) {
    const engine = State.getSoundscapeEngine(playlist);
    if (engine?.isOneShotActive?.(ps.id)) return { eta: "Playing", etaMs: null, armed: false };
    if (!ps?.playing) return { eta: "Idle", etaMs: null, armed: false };
    if (engine?.isOneShotPending?.(ps.id)) return { eta: "Loading", etaMs: null, armed: false };

    const etaMs = engine?.getNextFireEtaMs?.(ps.id);
    if (Number.isFinite(etaMs)) {
        const displayEtaMs = Math.max(1000, etaMs);
        return {
            eta: `Next in ~${Math.ceil(displayEtaMs / 1000)}s\u2026`,
            etaMs: displayEtaMs,
            armed: true,
        };
    }
    if (engine) return { eta: "Armed", etaMs: null, armed: true };
    return { eta: "Idle", etaMs: null, armed: false };
}

function _formatSoundscapeEta(etaMs) {
    if (!Number.isFinite(etaMs)) return "";
    return `~${Math.max(1, Math.ceil(etaMs / 1000))}s`;
}

function _getNextProceduralEtaMs(procs) {
    let minMs = Infinity;
    for (const proc of procs) {
        const etaMs = proc?.sos?.proceduralEtaMs;
        if (Number.isFinite(etaMs)) minMs = Math.min(minMs, etaMs);
    }
    return Number.isFinite(minMs) ? minMs : null;
}

function _pluralize(count, singular, plural = `${singular}s`) {
    return count === 1 ? singular : plural;
}

function _buildSoundscapeSummary(beds, procs) {
    const bedsCount = beds.length;
    const procsCount = procs.length;
    const nextEta = _formatSoundscapeEta(_getNextProceduralEtaMs(procs));
    return {
        bedsCount,
        procsCount,
        bedsLabel: `${bedsCount} ${_pluralize(bedsCount, "bed")} playing`,
        procsLabel: `${procsCount} ambient ${_pluralize(procsCount, "sound")} armed`,
        nextEta,
        nextMeta: nextEta ? `next ${nextEta}` : "",
    };
}

function _isSoundscapeGroupCollapsed(playlist, isSoundscape = true) {
    if (!playlist || !isSoundscape) return false;
    const saved = game.user.getFlag(MODULE_ID, `cp-collapsed.${playlist.id}`);
    return saved !== false;
}

function _buildCurrentlyPlayingGroups(soundContexts) {
    const groups = [];
    let currentGroup = null;

    for (const soundCtx of soundContexts) {
        const playlist = game.playlists.get(soundCtx.playlistId);
        const isSoundscape = !!soundCtx.sos?.soundscapeActive;

        if (!currentGroup || currentGroup.playlistId !== soundCtx.playlistId) {
            const collapsed = _isSoundscapeGroupCollapsed(playlist, isSoundscape);
            currentGroup = {
                playlistId: soundCtx.playlistId,
                playlistName: playlist?.name ?? soundCtx.sos?.playlistName ?? "",
                isSoundscape,
                polyphony: soundCtx.sos?.soundscapePolyphony ?? null,
                isGM: game.user.isGM,
                collapsed,
                ariaExpanded: collapsed ? "false" : "true",
                caretIcon: collapsed ? "fa-caret-right" : "fa-caret-down",
                toggleTooltip: collapsed ? "Expand Soundscape" : "Collapse Soundscape",
                beds: [],
                procs: [],
                sounds: [],
                stopAllAvailable: isSoundscape && game.user.isGM,
                procCountLabel: "",
                summary: null,
            };
            groups.push(currentGroup);
        }

        currentGroup.sounds.push(soundCtx);
        if (!currentGroup.isSoundscape) continue;

        if (soundCtx.sos?.showProceduralCard) currentGroup.procs.push(soundCtx);
        else currentGroup.beds.push(soundCtx);

        currentGroup.polyphony = currentGroup.polyphony ?? soundCtx.sos?.soundscapePolyphony ?? null;
    }

    for (const group of groups) {
        if (!group.isSoundscape) continue;
        group.summary = _buildSoundscapeSummary(group.beds, group.procs);
        group.procCountLabel = `${group.procs.length}`;
    }

    return groups;
}

function _getCurrentlyPlayingSections(root = ui.playlists?.element ?? document) {
    const element = root?.element ?? root;
    if (!element?.querySelectorAll) return [];
    if (element.matches?.(".currently-playing")) return [element];
    return Array.from(element.querySelectorAll(".currently-playing"));
}

function _soundscapeStateCanUpdateInPlace(context) {
    return context?.soundscapeOnly === true;
}

function _mergeUiStateContexts(current, next = {}) {
    const normalizedNext = {
        ...next,
        soundscapeOnly: next.soundscapeOnly === true,
    };
    if (!current) return normalizedNext;

    const reasons = new Set([
        ...(Array.isArray(current.reasons) ? current.reasons : []),
        current.reason,
        ...(Array.isArray(normalizedNext.reasons) ? normalizedNext.reasons : []),
        normalizedNext.reason,
    ].filter(Boolean));

    return {
        ...current,
        ...normalizedNext,
        soundscapeOnly: current.soundscapeOnly === true && normalizedNext.soundscapeOnly === true,
        reason: Array.from(reasons).join(",") || undefined,
        reasons: Array.from(reasons),
    };
}

function _getSyntheticPlaylistMode(playlist) {
    if (
        playlist?.mode === CONST.PLAYLIST_MODES.DISABLED &&
        Flags.getPlaylistFlag(playlist, "soundscapeMode")
    ) {
        return SOUNDSCAPE_MODE_ICON;
    }
    return foundry.applications.sidebar.tabs.PlaylistDirectory.PLAYLIST_MODES[playlist?.mode];
}

// =========================================================================
// Initialization
// =========================================================================

/**
 * Register the custom Currently Playing templates and libWrapper patches.
 * Called from bootstrap/lifecycle.js during the `ready` hook.
 */
export function registerCurrentlyPlaying() {
    const sosTemplate = `modules/${MODULE_ID}/templates/currently-playing.hbs`;
    const sosPartials = [
        `modules/${MODULE_ID}/templates/sos-sound-partial.hbs`,
        `modules/${MODULE_ID}/templates/sos-sound-content.hbs`,
        `modules/${MODULE_ID}/templates/sos-soundscape-group.hbs`,
    ];

    // Patch PARTS.playing on the ACTUAL CONFIG.ui.playlists class.
    // When third-party modules (Monks, Playlist Enchantment) replace
    // CONFIG.ui.playlists with a subclass, that subclass defines its own
    // static PARTS which shadow the base PlaylistDirectory.PARTS.
    // The integrations layer patches the correct class.
    Integrations.patchPlayingParts(sosTemplate, sosPartials);

    // Wrap _preparePlayingContext to enrich with module state.
    // This targets the base class prototype — subclasses that call
    // super._preparePlayingContext() will trigger this wrapper.
    libWrapper.register(
        MODULE_ID,
        "foundry.applications.sidebar.tabs.PlaylistDirectory.prototype._preparePlayingContext",
        _wrapPreparePlayingContext,
        "WRAPPER"
    );

    // Foundry's updateTimestamps() assumes every currently-playing row has a
    // `.pause` control. Our procedural card intentionally replaces the normal
    // transport row, so we add a compatibility guard before the core updater runs.
    // MIXED, not WRAPPER: the wrapper skips the native updater when SoS rows own
    // the visible timers. libWrapper unregisters a WRAPPER that does not chain,
    // and when another module's directory subclass (Playlist Enchantment) sits
    // above it on the stack, that unregister is attributed to the other module
    // and refused once a second.
    libWrapper.register(
        MODULE_ID,
        "foundry.applications.sidebar.tabs.PlaylistDirectory.prototype.updateTimestamps",
        _wrapUpdateTimestamps,
        "MIXED"
    );

    // Overlay the synthetic Soundscape icon in the sidebar playlist row when a
    // playlist is in the Disabled + soundscapeMode-flag state.
    libWrapper.register(
        MODULE_ID,
        "foundry.applications.sidebar.tabs.PlaylistDirectory.prototype._preparePlaylistContext",
        _wrapPreparePlaylistContext,
        "WRAPPER"
    );

    _registerPlaylistScrollPreservation();

    // Listen for state changes to trigger re-renders
    let pendingRenderContext = null;
    const debouncedRender = foundry.utils.debounce(() => {
        const context = pendingRenderContext ?? {};
        pendingRenderContext = null;

        if (_soundscapeStateCanUpdateInPlace(context)) {
            const updated = _updateSoundscapeReadouts(ui.playlists);
            if (updated) return;
        }

        ui.playlists?.render({ parts: ["playing"] });
    }, 50);
    Hooks.on(`${MODULE_ID}.stateChanged`, (context = {}) => {
        pendingRenderContext = _mergeUiStateContexts(pendingRenderContext, context);
        debouncedRender();
    });

    // Hook into renderPlaylistDirectory to attach event delegation
    Hooks.on("renderPlaylistDirectory", _onRenderPlaylistDirectory);
    Hooks.on("deletePlaylistSound", (sound) => {
        if (sound?.uuid) _timestampProxyWarnings.delete(sound.uuid);
    });

    debug("[CurrentlyPlaying] Registered custom templates and wrappers.");
    if (Integrations.hasConflictingModules) {
        debug(
            `[CurrentlyPlaying] Patched through integration layer ` +
            `(actual class: ${CONFIG.ui.playlists?.name || "unknown"})`
        );
    }
}

// =========================================================================
// Context Enrichment
// =========================================================================

/**
 * libWrapper WRAPPER for PlaylistDirectory._preparePlayingContext.
 * Adds module-specific data to the template context.
 */
async function _wrapPreparePlayingContext(wrapped, context, options) {
    await wrapped.call(this, context, options);

    if (!context.currentlyPlaying) return;

    const soundContexts = Array.from(context.currentlyPlaying.sounds);
    const seen = new Set(soundContexts.map((soundCtx) => `${soundCtx.playlistId}:${soundCtx.id}`));
    const playlistOrder = new Map();

    for (const soundCtx of soundContexts) {
        if (!playlistOrder.has(soundCtx.playlistId)) {
            playlistOrder.set(soundCtx.playlistId, playlistOrder.size);
        }
    }

    // Inject synthetic entries for armed procedural tracks that Foundry's
    // native list missed. Only procedurals with playing: true (user-armed)
    // belong here — idle procedurals stay out of Currently Playing.
    for (const playlist of game.playlists) {
        const playbackMode = Flags.getPlaybackMode(playlist);
        const soundscapeActive = playbackMode.soundscape;
        const engine = State.getSoundscapeEngine(playlist);
        if (!soundscapeActive || !engine) continue;
        if (!playlistOrder.has(playlist.id)) {
            playlistOrder.set(playlist.id, playlistOrder.size);
        }

        for (const soundId of playlist.playbackOrder) {
            const ps = playlist.sounds.get(soundId);
            if (!ps || !Flags.getSoundFlag(ps, "isProcedural")) continue;
            if (!ps.playing) continue;

            const key = `${playlist.id}:${ps.id}`;
            if (seen.has(key)) continue;

            soundContexts.push({
                id: ps.id,
                uuid: ps.uuid,
                isOwner: ps.isOwner,
                name: ps.name,
                playing: false,
                repeat: ps.repeat,
                playlistId: playlist.id,
                css: "",
                play: {
                    icon: "fa-solid fa-play",
                    label: "PLAYLIST.SoundPlay",
                },
            });
            seen.add(key);
        }
    }

    // Enrich each sound context with module state.
    const playlistPolyphony = new Map();
    for (const soundCtx of soundContexts) {
        const playlist = game.playlists.get(soundCtx.playlistId);
        const ps = playlist?.sounds.get(soundCtx.id);
        if (!ps) {
            soundCtx.sos = {};
            continue;
        }

        const loopConfig = Flags.getLoopConfig(ps);
        const looper = State.getActiveLooper(ps);
        // A playlist still on volume normalization shows its old level, locked,
        // until the controller converts it the next time it stops.
        const normEnabled = Flags.isLegacyNormalized(playlist);
        const hasOverride = Flags.getSoundFlag(ps, "allowVolumeOverride");
        const playlistVolume = normEnabled
            ? Flags.getPlaylistFlag(playlist, "normalizedVolume") ?? 0.5
            : Flags.getPlaylistFlag(playlist, "playlistVolume") ?? 1;
        const lockedTooltip = "This playlist's volume settings are updated the next time it stops playing.";
        const personalVolumeEnabled = Flags.isPersonalAudioMixEnabled();
        const personalVolume = Flags.getPersonalPlaylistVolume(playlist, {
            fallbackSound: ps,
            fallbackToShared: true,
        });
        const personalTrackVolume = Flags.getPersonalTrackVolumeInput(ps);

        const playbackMode = Flags.getPlaybackMode(playlist);
        const silenceEnabled = playbackMode.silence;
        const crossfadeEnabled = playbackMode.crossfade;
        const soundscapeActive = playbackMode.soundscape;
        const isProcedural = !!Flags.getSoundFlag(ps, "isProcedural");
        const isSilenceGap = !!Flags.getSoundFlag(ps, "isSilenceGap");
        const showTrackNavigation = [
            CONST.PLAYLIST_MODES.SEQUENTIAL,
            CONST.PLAYLIST_MODES.SHUFFLE,
        ].includes(playlist.mode);
        const playbackPosition = _getSoundPlaybackPosition(ps);
        const progressPct = playbackPosition.progressPct;
        const fadeZones = _getSoundFadeZones(playlist, ps, playbackPosition.duration);
        soundCtx.currentTime = _formatCurrentlyPlayingTime(playbackPosition.currentTime);
        soundCtx.durationTime = _formatCurrentlyPlayingDuration(playbackPosition.duration);
        _normalizeCurrentlyPlayingControls(soundCtx, ps);
        _debugTimestamp("render-context", ps, playbackPosition, null, {
            formattedCurrent: soundCtx.currentTime,
            formattedDuration: soundCtx.durationTime,
        });

        // Procedural countdown readout (local clock, so each client sees its own ETA).
        let proceduralEta = "";
        let proceduralEtaMs = null;
        let proceduralArmed = false;
        let proceduralPlayChance = null;
        let showProceduralPlayChance = false;
        let soundscapePolyphony = null;
        let proceduralGroup = null;
        if (soundscapeActive && isProcedural) {
            const proceduralStatus = _getSoundscapeProceduralStatus(playlist, ps);
            proceduralEta = proceduralStatus.eta;
            proceduralEtaMs = proceduralStatus.etaMs;
            proceduralArmed = proceduralStatus.armed;

            const engine = State.getSoundscapeEngine(playlist);
            const chance = Flags.resolveProceduralField(ps, "playChance");
            if (Number.isFinite(chance) && chance < 100) {
                proceduralPlayChance = Math.round(chance);
                showProceduralPlayChance = true;
            }
            if (engine?.getPolyphony) {
                soundscapePolyphony = engine.getPolyphony();
                playlistPolyphony.set(playlist.id, soundscapePolyphony);
            }
            const group = Flags.getSoundscapeGroupForSound(ps);
            const groupState = group ? engine?.getGroupPolyphony?.(group.id) : null;
            if (group) {
                const remainingMs = Math.max(0, Number(groupState?.nextEligibleAt) - Date.now());
                proceduralGroup = {
                    id: group.id,
                    name: group.name,
                    occupied: groupState?.occupied ?? 0,
                    max: group.maxPolyphony,
                    coolingDown: remainingMs > 0,
                    cooldownRemainingSec: Math.ceil(remainingMs / 1000),
                };
            }
        }

        const loopUi = _buildCurrentlyPlayingLoopUi(loopConfig, looper, playbackPosition);

        soundCtx.sos = {
            // Playlist identity
            playlistName: playlist.name,

            // Playlist-level toggles
            silenceEnabled,
            crossfadeEnabled,
            soundscapeActive,
            showTrackNavigation,

            // Loop state
            loopEnabled: loopConfig.enabled,
            loopActive: loopConfig.active,
            ...loopUi,

            // Procedural one-shot state
            isProcedural,
            isSilenceGap,
            isBedTrack: soundscapeActive && ps.repeat && !isProcedural,
            showProceduralCard: soundscapeActive && isProcedural,
            showProgressCard: !isProcedural,
            showGroupBedCard: soundscapeActive && !isProcedural,
            proceduralEta,
            proceduralEtaMs,
            proceduralArmed,
            proceduralPlayChance,
            showProceduralPlayChance,
            proceduralGroup,
            soundscapePolyphony,

            // Normalization
            playlistVolume,
            playlistVolumeLocked: normEnabled,
            playlistVolumeTooltip: normEnabled ? lockedTooltip : "Playlist Volume: scales every track in this playlist, for everyone.",
            personalVolumeEnabled,
            personalVolume,
            personalTrackVolume,
            personalTrackVolumeOverridden: Flags.hasPersonalTrackVolume(ps),
            progressPct: progressPct.toFixed(2),
            ...fadeZones,
            isGM: game.user.isGM,

            // Playlist mode
            isShuffleMode: playlist.mode === CONST.PLAYLIST_MODES.SHUFFLE,
            playlistMode: _getSyntheticPlaylistMode(playlist),
        };

        // An unconverted playlist still forces one level on its tracks.
        if (normEnabled && !hasOverride && soundCtx.volume && !soundCtx.sos.personalVolumeEnabled) {
            soundCtx.volume.disabled = true;
            soundCtx.volume.dataset = { ...soundCtx.volume.dataset, tooltip: lockedTooltip };
        }
    }

    _sortCurrentlyPlayingContexts(soundContexts, playlistOrder);

    let lastPlaylistId = null;
    for (const soundCtx of soundContexts) {
        const isPlaylistGroupStart = soundCtx.playlistId !== lastPlaylistId;
        const groupPolyphony =
            playlistPolyphony.get(soundCtx.playlistId) ?? soundCtx.sos.soundscapePolyphony ?? null;
        if (groupPolyphony) {
            soundCtx.sos.soundscapePolyphony = groupPolyphony;
        }
        soundCtx.sos.showPlaylistHeader = isPlaylistGroupStart;
        soundCtx.sos.isPlaylistGroupStart = isPlaylistGroupStart;
        // Playlist Volume is the GM's control; players are not shown a slider they cannot move.
        soundCtx.sos.showPlaylistVolumeRow = !!(
            soundCtx.sos.isGM &&
            !soundCtx.sos.isSilenceGap &&
            !soundCtx.sos.showProceduralCard &&
            (!soundCtx.sos.soundscapeActive || isPlaylistGroupStart)
        );
        soundCtx.sos.showPersonalVolumeRow = !!(
            soundCtx.sos.personalVolumeEnabled &&
            !soundCtx.sos.showProceduralCard &&
            isPlaylistGroupStart
        );
        soundCtx.sos.showPersonalTrackVolume = !!(
            soundCtx.sos.personalVolumeEnabled &&
            !soundCtx.sos.showProceduralCard
        );
        soundCtx.sos.showSoundscapePolyphony = isPlaylistGroupStart && !!groupPolyphony;
        lastPlaylistId = soundCtx.playlistId;
    }

    context.currentlyPlaying.sounds = soundContexts;
    context.currentlyPlaying.groups = _buildCurrentlyPlayingGroups(soundContexts);
}

function _sortCurrentlyPlayingContexts(soundContexts, playlistOrder) {
    const soundOrderCache = new Map();
    const getSoundOrder = (playlistId, soundId) => {
        let order = soundOrderCache.get(playlistId);
        if (!order) {
            const playlist = game.playlists.get(playlistId);
            order = new Map((playlist?.playbackOrder ?? []).map((id, index) => [id, index]));
            soundOrderCache.set(playlistId, order);
        }
        return order.get(soundId) ?? Number.MAX_SAFE_INTEGER;
    };

    soundContexts.sort((a, b) => {
        const playlistDelta =
            (playlistOrder.get(a.playlistId) ?? Number.MAX_SAFE_INTEGER) -
            (playlistOrder.get(b.playlistId) ?? Number.MAX_SAFE_INTEGER);
        if (playlistDelta) return playlistDelta;

        const proceduralDelta =
            Number(!!a.sos?.showProceduralCard) - Number(!!b.sos?.showProceduralCard);
        if (proceduralDelta) return proceduralDelta;

        const soundDelta = getSoundOrder(a.playlistId, a.id) - getSoundOrder(b.playlistId, b.id);
        if (soundDelta) return soundDelta;

        return a.name.localeCompare(b.name);
    });
}

function _hasCurrentlyPlayingReadouts(app = ui.playlists) {
    return _getCurrentlyPlayingSections(app).some((section) =>
        !!section.querySelector(".sos-progress-fill, .sos-progress-bar--segmented, .sos-procedural-eta, .sos-soundscape-strip")
    );
}

function _startCurrentlyPlayingTicker() {
    if (_currentlyPlayingTicker) return;
    _currentlyPlayingTicker = globalThis.setInterval(
        _tickCurrentlyPlayingReadouts,
        CURRENTLY_PLAYING_TICK_MS
    );
}

function _stopCurrentlyPlayingTicker() {
    if (!_currentlyPlayingTicker) return;
    globalThis.clearInterval(_currentlyPlayingTicker);
    _currentlyPlayingTicker = null;
}

function _syncCurrentlyPlayingTicker(app = ui.playlists, { immediate = true } = {}) {
    if (_hasCurrentlyPlayingReadouts(app)) {
        _startCurrentlyPlayingTicker();
        if (immediate) _tickCurrentlyPlayingReadouts(app);
    } else {
        _stopCurrentlyPlayingTicker();
    }
}

function _tickCurrentlyPlayingReadouts(app = ui.playlists) {
    _updateProgressBars(app);
    _updateSoundscapeReadouts(app);
    if (!_hasCurrentlyPlayingReadouts(app)) _stopCurrentlyPlayingTicker();
}

/**
 * Ensure custom currently-playing rows still satisfy Foundry's DOM assumptions
 * before PlaylistDirectory.updateTimestamps() runs.
 */
function _wrapUpdateTimestamps(wrapped, ...args) {
    _ensureTimestampCompatibility(this);
    const hasSosRows = _getCurrentlyPlayingSections(this).some((section) =>
        !!section.querySelector(".sos-progress-card, .sos-procedural-eta, .sos-soundscape-strip")
    );
    const result = hasSosRows ? undefined : wrapped.call(this, ...args);
    _updateProgressBars(this);
    _updateSoundscapeReadouts(this);
    _syncCurrentlyPlayingTicker(this, { immediate: false });
    return result;
}

function _registerPlaylistScrollPreservation() {
    if (_playlistScrollPreservationRegistered) return;
    _playlistScrollPreservationRegistered = true;

    try {
        libWrapper.register(
            MODULE_ID,
            "foundry.applications.sidebar.tabs.PlaylistDirectory.prototype._preSyncPartState",
            function (wrapped, partId, newElement, priorElement, state) {
                const shouldTrack = ["playing", "directory"].includes(partId);
                if (shouldTrack) {
                    _rememberPlaylistDirectoryScroll(this);
                }
                return wrapped.call(this, partId, newElement, priorElement, state);
            },
            "WRAPPER"
        );

        libWrapper.register(
            MODULE_ID,
            "foundry.applications.sidebar.tabs.PlaylistDirectory.prototype._syncPartState",
            function (wrapped, partId, newElement, priorElement, state) {
                const shouldTrack = ["playing", "directory"].includes(partId);
                const result = wrapped.call(this, partId, newElement, priorElement, state);
                if (shouldTrack) {
                    _schedulePlaylistDirectoryScrollRestore(this, `_syncPartState:${partId}`);
                }
                return result;
            },
            "WRAPPER"
        );
    } catch (err) {
        debug(`[CurrentlyPlaying] Failed to register playlist scroll preservation: ${err?.message}`);
    }
}

/**
 * Replace the mode icon for Soundscape playlists with the dice-d20 entry so
 * the sidebar cycle icon matches the Currently Playing cycle button.
 */
function _wrapPreparePlaylistContext(wrapped, root, playlist) {
    const ctx = wrapped.call(this, root, playlist);
    if (
        playlist?.mode === CONST.PLAYLIST_MODES.DISABLED &&
        Flags.getPlaylistFlag(playlist, "soundscapeMode")
    ) {
        ctx.mode = SOUNDSCAPE_MODE_ICON;
    }
    return ctx;
}

function _ensureNativeTimestampProxy(row) {
    if (!row || row.querySelector(".sos-native-timestamp-proxy")) return false;

    const proxy = document.createElement("span");
    proxy.className = "sos-native-timestamp-proxy sos-timestamp-proxy";
    proxy.setAttribute("aria-hidden", "true");

    const current = document.createElement("span");
    current.className = "current";
    const duration = document.createElement("span");
    duration.className = "duration";
    const pause = document.createElement("i");
    pause.className = "pause fa-solid fa-pause";

    proxy.append(current, duration, pause);
    row.append(proxy);
    return true;
}

function _ensureTimestampCompatibility(app) {
    const sections = document.querySelectorAll(".playlists-sidebar .currently-playing");
    if (!sections.length || !app?._playing?.sounds?.length) return;

    for (const section of sections) {
        for (const sound of app._playing.sounds) {
            const row = section.querySelector(`.sound[data-sound-uuid="${sound.uuid}"]`);
            if (!row) continue;
            const addedProxy = _ensureNativeTimestampProxy(row);

            if (!addedProxy || _timestampProxyWarnings.has(sound.uuid)) continue;
            const soundType = Flags.getSoundFlag(sound, "isProcedural") ? "procedural" : "standard";
            debug(
                `[CurrentlyPlaying] Added native timestamp proxy for ` +
                `"${sound.name}" in "${sound.parent?.name}" (${soundType}).`
            );
            _timestampProxyWarnings.add(sound.uuid);
        }
    }
}

function _updateProgressBars(app) {
    const sections = _getCurrentlyPlayingSections(app);
    if (!sections.length) return false;

    let foundProgressRow = false;
    for (const section of sections) {
        const rows = section.querySelectorAll(".sound[data-playlist-id][data-sound-id]");
        for (const row of rows) {
            const fill = row.querySelector(".sos-progress-fill");
            const segmentedBar = row.querySelector(".sos-progress-bar--segmented");
            if (!fill && !segmentedBar) continue;

            const playlist = game.playlists.get(row.dataset.playlistId);
            const sound = playlist?.sounds.get(row.dataset.soundId);
            if (!sound) continue;

            foundProgressRow = true;
            const beforeRow = _getRowTimestampDebug(row);
            const position = _getSoundPlaybackPosition(sound);
            _debugTimestamp("tick-before", sound, position, row, { beforeRow });
            if (fill) {
                fill.style.width = `${position.progressPct.toFixed(2)}%`;

                const fadeZones = _getSoundFadeZones(playlist, sound, position.duration);
                _updateProgressFadeZone(row.querySelector(".sos-progress-fade-in"), {
                    show: fadeZones.showFadeInZone,
                    widthPct: fadeZones.fadeInPct,
                    label: fadeZones.fadeInLabel,
                });
                _updateProgressFadeZone(row.querySelector(".sos-progress-fade-out"), {
                    show: fadeZones.showFadeOutZone,
                    leftPct: fadeZones.fadeOutStartPct,
                    widthPct: fadeZones.fadeOutPct,
                    label: fadeZones.fadeOutLabel,
                });
            }

            if (segmentedBar) {
                const loopUi = _buildCurrentlyPlayingLoopUi(
                    Flags.getLoopConfig(sound),
                    State.getActiveLooper(sound),
                    position
                );
                _updateSegmentedProgressBar(segmentedBar, loopUi);
                _updateSegBand(row.querySelector(".sos-seg-band"), loopUi);
            }

            const currentEl = row.querySelector(".sound-timer .sos-current");
            if (currentEl) currentEl.textContent = _formatCurrentlyPlayingTime(position.currentTime);

            const durationEl = row.querySelector(".sound-timer .sos-duration");
            if (durationEl) {
                durationEl.textContent = _formatCurrentlyPlayingDuration(position.duration);
            }
            _debugTimestamp("write-progress", sound, position, row, { beforeRow });
        }
    }

    return foundProgressRow;
}

function _updateSegmentedProgressBar(bar, loopUi) {
    if (!bar || !loopUi?.showSegmentedProgress) return;

    const trackFill = bar.querySelector(".sos-progress-track-fill");
    if (trackFill) trackFill.style.width = `${loopUi.loopTrackProgressPct ?? "0.00"}%`;

    const playhead = bar.querySelector(".sos-progress-playhead");
    if (playhead) playhead.style.left = `${loopUi.loopTrackProgressPct ?? "0.00"}%`;

    const segmentEls = Array.from(bar.querySelectorAll(".sos-progress-segment"));
    if (segmentEls.length !== loopUi.loopSegments.length) return;

    for (const [index, segmentEl] of segmentEls.entries()) {
        const segment = loopUi.loopSegments[index];
        segmentEl.classList.toggle("is-current", !!segment?.isCurrent);
        segmentEl.classList.toggle("is-past", !!segment?.isPast);
        segmentEl.style.left = `${segment?.startPct ?? "0.00"}%`;
        segmentEl.style.width = `${segment?.widthPct ?? "0.00"}%`;
        segmentEl.style.setProperty("--sos-loop-segment-color", segment?.color ?? "#ee9b3a");
        segmentEl.style.setProperty("--sos-loop-segment-soft-color", segment?.softColor ?? "rgba(238, 155, 58, 0.33)");
        segmentEl.style.setProperty("--sos-loop-segment-fill-color", segment?.fillColor ?? "rgba(238, 155, 58, 0.8)");
        if (segment?.tooltip) segmentEl.dataset.tooltip = segment.tooltip;

        const fill = segmentEl.querySelector(".sos-progress-segment-fill");
        if (fill) fill.style.width = `${segment?.fillPct ?? "0.00"}%`;
    }
}

function _setButtonDisabled(button, disabled) {
    if (!button) return;
    button.disabled = !!disabled;
    button.classList.toggle("disabled", !!disabled);
}

function _updateSegBand(band, loopUi) {
    if (!band || !loopUi?.showSegBand) return;

    const currentEl = band.querySelector(".sos-seg-band-count .current");
    if (currentEl) currentEl.textContent = String(loopUi.loopCurrentSegIdx1 || 0);

    const totalEl = band.querySelector(".sos-seg-band-count .total");
    if (totalEl) totalEl.textContent = String(loopUi.loopTotalSegments || 0);

    const nameEl = band.querySelector(".sos-seg-band-name");
    if (nameEl) {
        const label = loopUi.loopCurrentSegmentLabel || "";
        nameEl.textContent = label;
        nameEl.title = label;
    }

    const disabledForUser = !game.user?.isGM;
    _setButtonDisabled(
        band.querySelector('[data-sos-action="loopPrev"]'),
        disabledForUser || !loopUi.canSkipPrev
    );
    _setButtonDisabled(
        band.querySelector('[data-sos-action="loopNext"]'),
        disabledForUser || !loopUi.canSkipNext
    );
    _setButtonDisabled(
        band.querySelector('[data-sos-action="loopBreak"]'),
        disabledForUser || !loopUi.canBreakLoop
    );
    _setButtonDisabled(
        band.querySelector('[data-sos-action="loopDisable"]'),
        disabledForUser || !loopUi.canDisableLoops
    );
}

function _updateProgressFadeZone(element, { show, leftPct = "0.00", widthPct = "0.00", label = "" } = {}) {
    if (!element) return;
    element.hidden = !show;
    if (!show) {
        element.style.left = "0%";
        element.style.width = "0%";
        element.removeAttribute("data-tooltip");
        return;
    }

    element.style.left = `${leftPct}%`;
    element.style.width = `${widthPct}%`;
    element.dataset.tooltip = label;
}

function _dataSelector(attribute, value) {
    const text = String(value ?? "");
    const escaped = globalThis.CSS?.escape
        ? CSS.escape(text)
        : text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `[${attribute}="${escaped}"]`;
}

function _setTextAndVisibility(element, text) {
    if (!element) return false;
    const nextText = text ?? "";
    const wasHidden = element.hidden;
    let changed = false;

    if (element.textContent !== nextText) {
        element.textContent = nextText;
        changed = true;
    }
    element.hidden = !nextText;
    return changed || element.hidden !== wasHidden;
}

function _updateSoundscapeReadouts(app) {
    const sections = _getCurrentlyPlayingSections(app);
    if (!sections.length) return false;

    let updated = false;
    for (const playlist of game.playlists ?? []) {
        const playbackMode = Flags.getPlaybackMode(playlist);
        const engine = State.getSoundscapeEngine(playlist);
        if (!playbackMode.soundscape && !engine) continue;

        const playlistSelector = _dataSelector("data-playlist-id", playlist.id);
        const polyphony = engine?.getPolyphony?.();
        if (polyphony) {
            for (const section of sections) {
                const valueEl = section.querySelector(`${playlistSelector} .sos-polyphony-value`);
                if (!valueEl) continue;
                const nextText = `${polyphony.active}/${polyphony.max}`;
                if (valueEl.textContent !== nextText) valueEl.textContent = nextText;
                updated = true;
            }
        }

        const proceduralStatuses = [];
        for (const soundId of playlist.playbackOrder ?? []) {
            const ps = playlist.sounds.get(soundId);
            if (!ps || !Flags.getSoundFlag(ps, "isProcedural")) continue;

            const status = playbackMode.soundscape
                ? _getSoundscapeProceduralStatus(playlist, ps)
                : { eta: "Idle", etaMs: null, armed: false };
            proceduralStatuses.push({ sos: { proceduralEtaMs: status.etaMs } });
            const rowSelector = `.sound${playlistSelector}${_dataSelector("data-sound-id", ps.id)}`;

            for (const section of sections) {
                const row = section.querySelector(rowSelector);
                if (!row) continue;

                const etaEl = row.querySelector(".sos-procedural-eta");
                if (etaEl && etaEl.textContent !== status.eta) {
                    etaEl.textContent = status.eta;
                }

                const fireButton = row.querySelector('.sos-procedural-fire-btn[data-sos-action="soundscapeFireNow"]');
                if (fireButton) {
                    const group = Flags.getSoundscapeGroupForSound(ps);
                    const groupState = group ? engine?.getGroupPolyphony?.(group.id) : null;
                    const globalFull = !!polyphony && polyphony.active >= polyphony.max;
                    const groupFull = !!groupState && groupState.occupied >= groupState.max;
                    fireButton.disabled = !status.armed || !game.user?.isGM || globalFull || groupFull;
                }

                const groupBadge = row.querySelector(".sos-procedural-group-badge");
                const group = Flags.getSoundscapeGroupForSound(ps);
                const groupState = group ? engine?.getGroupPolyphony?.(group.id) : null;
                if (groupBadge && group && groupState) {
                    const remainingMs = Math.max(0, Number(groupState.nextEligibleAt) - Date.now());
                    const cooldownText = remainingMs > 0
                        ? ` — cooldown ${Math.ceil(remainingMs / 1000)}s`
                        : "";
                    groupBadge.textContent =
                        `${group.name} ${groupState.occupied}/${groupState.max}${cooldownText}`;
                    groupBadge.classList.toggle("is-cooling-down", remainingMs > 0);
                }

                updated = true;
            }
        }

        const nextMeta = (() => {
            const nextEta = _formatSoundscapeEta(_getNextProceduralEtaMs(proceduralStatuses));
            return nextEta ? `next ${nextEta}` : "";
        })();

        for (const section of sections) {
            const groupSelector = `.sos-soundscape-strip${playlistSelector}`;
            const summaryMeta = section.querySelector(`${groupSelector} .sos-summary-row.proc .meta`);
            const sectionNext = section.querySelector(`${groupSelector} .sos-proc-section-header .next`);
            updated = _setTextAndVisibility(summaryMeta, nextMeta) || updated;
            updated = _setTextAndVisibility(sectionNext, nextMeta) || updated;
        }
    }

    return updated;
}

function _syncCurrentlyPlayingVisibility(app, cp) {
    const hasRenderedRows = !!cp.querySelector(".sound, .sos-soundscape-strip");
    const nativeCount = app?._playing?.sounds?.length ?? 0;
    const shouldShow = hasRenderedRows || nativeCount > 0;
    if (cp.hidden === !shouldShow) return;

    cp.hidden = !shouldShow;
    debug(
        `[CurrentlyPlaying] ${shouldShow ? "Showing" : "Hiding"} widget ` +
        `(rows=${hasRenderedRows ? "yes" : "no"}, native=${nativeCount})`
    );
}

// =========================================================================
// Event Delegation
// =========================================================================

/**
 * Attach delegated event listeners to the Currently Playing section.
 * Called on every renderPlaylistDirectory.
 */
function _onRenderPlaylistDirectory(app, html, context, options) {
    const el = html instanceof jQuery ? html[0] : html;
    _schedulePlaylistDirectoryScrollRestore(app, "renderPlaylistDirectory");
    _attachPlaylistDirectoryWheelGuard(el);

    const cp = el.querySelector?.(".currently-playing") ?? el.closest?.(".currently-playing");
    if (!cp) return;

    _syncCurrentlyPlayingVisibility(app, cp);
    _syncCurrentlyPlayingTicker(app);

    // Delegated click handler for all module-specific actions
    cp.removeEventListener("click", _handleSosClick);
    cp.addEventListener("click", _handleSosClick);

    cp.removeEventListener("keydown", _handleSosKeydown);
    cp.addEventListener("keydown", _handleSosKeydown);

    // Delegated change handler for playlist volume sliders
    cp.removeEventListener("change", _handlePlaylistVolumeChange);
    cp.addEventListener("change", _handlePlaylistVolumeChange);

    cp.removeEventListener("input", _handlePlaylistVolumeInput);
    cp.addEventListener("input", _handlePlaylistVolumeInput);

    cp.removeEventListener("change", _handlePersonalPlaylistVolumeChange);
    cp.addEventListener("change", _handlePersonalPlaylistVolumeChange);

    cp.removeEventListener("input", _handlePersonalVolumeInput);
    cp.addEventListener("input", _handlePersonalVolumeInput);

    cp.removeEventListener("change", _handlePersonalTrackVolumeChange);
    cp.addEventListener("change", _handlePersonalTrackVolumeChange);

    // Keep wheel scrolling pinned to the combined Currently Playing list even
    // when the pointer is over a card control or another module captures the sidebar.
    cp.removeEventListener("wheel", _handleCurrentlyPlayingWheel);
    cp.addEventListener("wheel", _handleCurrentlyPlayingWheel, { passive: false });
}

/**
 * Handle click events on elements with data-sos-action attributes.
 */
async function _handleSosClick(event) {
    const actionEl = event.target.closest("[data-sos-action]");
    await _handleSosAction(event, actionEl);
}

async function _handleSosKeydown(event) {
    if (!["Enter", " "].includes(event.key)) return;
    if (event.target.closest?.("button, input, select, textarea, a[href]")) return;
    const actionEl = event.target.closest('[data-sos-action="toggleSoundscapeGroup"]');
    await _handleSosAction(event, actionEl);
}

async function _handleSosAction(event, actionEl) {
    if (!actionEl) return;
    if (actionEl.disabled || actionEl.classList.contains("disabled")) return;

    // Visual feedback on the current DOM element, released once the action
    // settles. The in-place soundscape readout refresh does not re-render the
    // row, so a Fire Now button would otherwise keep this class and stay inert.
    actionEl.classList.add("disabled");
    try {
        await _runSosAction(event, actionEl);
    } finally {
        actionEl.classList.remove("disabled");
    }
}

async function _runSosAction(event, actionEl) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();

    const action = actionEl.dataset.sosAction;
    const soundId = actionEl.dataset.soundId;
    const playlistId = actionEl.dataset.playlistId;

    // Re-render-safe double-click protection
    const actionKey = `${action}-${soundId || playlistId}`;
    if (_disabledActions.has(actionKey)) return;
    _disabledActions.add(actionKey);
    setTimeout(() => _disabledActions.delete(actionKey), 500);

    switch (action) {
        case "toggleLoop": {
            if (!game.user.isGM) return;
            const sound = findSoundById(soundId);
            if (!sound) return;
            const currentActive = Flags.getLoopConfig(sound).active;
            await sound.setFlag(MODULE_ID, "loopWithin.active", !currentActive);
            break;
        }

        case "prevTrack": {
            const playlist = game.playlists.get(playlistId);
            if (!playlist || !game.user.isGM) return;
            await playlist.playNext(soundId, { direction: -1 });
            break;
        }

        case "nextTrack": {
            const playlist = game.playlists.get(playlistId);
            if (!playlist || !game.user.isGM) return;
            await playlist.playNext(soundId, { direction: 1 });
            break;
        }

        case "soundscapeFireNow": {
            if (!game.user.isGM) return;
            const playlist = game.playlists.get(playlistId);
            const engine = playlist ? State.getSoundscapeEngine(playlist) : null;
            if (!engine?.fireOneShotNow) return;
            await engine.fireOneShotNow(soundId);
            break;
        }

        case "loopPrev": {
            if (!game.user.isGM) return;
            const sound = findSoundById(soundId);
            if (sound) await previousSegmentWithin(sound);
            break;
        }

        case "loopNext": {
            if (!game.user.isGM) return;
            const sound = findSoundById(soundId);
            if (sound) await nextSegmentWithin(sound);
            break;
        }

        case "loopBreak": {
            if (!game.user.isGM) return;
            const sound = findSoundById(soundId);
            if (sound) await breakLoopWithin(sound);
            break;
        }

        case "loopDisable": {
            if (!game.user.isGM) return;
            const sound = findSoundById(soundId);
            if (sound) await disableAllLoopsWithin(sound);
            break;
        }

        case "cyclePlaylistMode": {
            const playlist = game.playlists.get(playlistId);
            if (!playlist || !playlist.isOwner) return;
            await playlist.cycleMode();
            break;
        }

        case "soundscapeStopAll": {
            if (!game.user.isGM) return;
            const playlist = game.playlists.get(playlistId);
            if (!playlist) return;
            await playlist.stopAll();
            break;
        }

        case "toggleSoundscapeGroup": {
            const playlist = game.playlists.get(playlistId);
            if (!playlist) return;
            const flagPath = `cp-collapsed.${playlist.id}`;
            const current = _isSoundscapeGroupCollapsed(playlist, true);
            await game.user.setFlag(MODULE_ID, flagPath, !current);
            ui.playlists?.render({ parts: ["playing"] });
            break;
        }
    }
}

/**
 * Handle change events on the playlist volume slider.
 */
const _handlePlaylistVolumeChange = foundry.utils.debounce(async (event) => {
    const slider = event.target.closest(".sos-playlist-volume-slider");
    if (!slider) return;

    const playlistId = slider.dataset.playlistId;
    const playlist = game.playlists.get(playlistId);
    if (!playlist || !game.user.isGM || Flags.isLegacyNormalized(playlist)) return;

    const newVolume = _clampVolumeInput(slider.value, 1);
    debug(`[CurrentlyPlaying] Setting Playlist Volume for "${playlist.name}" to ${newVolume}`);
    await playlist.setFlag(MODULE_ID, "playlistVolume", newVolume);
}, 100);

/**
 * Move this client's master node while the GM drags Playlist Volume, so the
 * slider is heard at once. The saved value reaches every client on change.
 */
function _handlePlaylistVolumeInput(event) {
    const slider = event.target.closest?.(".sos-playlist-volume-slider");
    if (!slider) return;

    const playlist = game.playlists.get(slider.dataset.playlistId);
    if (!playlist || !game.user.isGM || Flags.isLegacyNormalized(playlist)) return;

    const position = _clampVolumeInput(slider.value, 1);
    Mixer.applyPlaylistVolume(playlist, {
        gain: foundry.audio.AudioHelper.inputToVolume(position),
        rampMs: 60,
    });
}

function _clampVolumeInput(value, fallback = 1) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.max(0, Math.min(1, num));
}

function _getSliderPlaylist(slider) {
    const playlistId = slider.dataset.playlistId;
    return playlistId ? game.playlists.get(playlistId) : null;
}

function _getSliderSound(slider) {
    const playlist = _getSliderPlaylist(slider);
    return playlist?.sounds?.get(slider.dataset.soundId) ?? null;
}

function _stopPersonalVolumeEvent(event) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
}

function _setRangePickerValue(rangePicker, value) {
    if (!rangePicker || !Number.isFinite(value)) return false;

    let changed = false;
    if (Number(rangePicker.value) !== value) {
        setRangePickerValueSilently(rangePicker, value);
        changed = true;
    }
    if (rangePicker.getAttribute?.("value") !== String(value)) {
        rangePicker.setAttribute?.("value", String(value));
        changed = true;
    }

    for (const input of rangePicker.querySelectorAll?.('input[type="range"], input[type="number"]') ?? []) {
        if (Number(input.value) === value) continue;
        input.value = String(value);
        changed = true;
    }

    return changed;
}

function _syncPersonalTrackSlidersForPlaylist(playlist, value) {
    if (!playlist) return;
    const selector = `.sos-personal-track-volume-slider${_dataSelector("data-playlist-id", playlist.id)}`;
    for (const control of document.querySelectorAll(selector)) {
        _setRangePickerValue(control, value);
    }
}

function _applyPersonalTrackSliderValue(slider) {
    if (!Flags.isPersonalAudioMixEnabled()) return;

    const soundDoc = _getSliderSound(slider);
    if (!soundDoc?.sound?.playing) return;
    if (State.isSoundFading(soundDoc.sound)) return;

    const newVolume = _clampVolumeInput(slider.value, 1);
    soundDoc.sound.volume = Flags.resolveTargetVolume(soundDoc, { trackInput: newVolume });
}

function _applyPersonalPlaylistSliderValue(slider) {
    if (!Flags.isPersonalAudioMixEnabled()) return;

    const playlist = _getSliderPlaylist(slider);
    if (!playlist) return;

    const newVolume = _clampVolumeInput(slider.value, 1);
    _syncPersonalTrackSlidersForPlaylist(playlist, newVolume);

    for (const ps of playlist.sounds ?? []) {
        const sound = ps.sound;
        if (!sound?.playing) continue;
        if (State.isSoundFading(sound)) continue;
        sound.volume = Flags.resolveTargetVolume(ps, { playlistVolume: newVolume });
    }

    const engine = State.getSoundscapeEngine(playlist);
    if (engine?.applyPersonalAudioMix) engine.applyPersonalAudioMix({ playlistVolume: newVolume });
    else engine?.applyPersonalPlaylistVolume?.({ playlistVolume: newVolume });
}

function _handlePersonalVolumeInput(event) {
    const trackSlider = event.target.closest(".sos-personal-track-volume-slider");
    if (trackSlider) {
        _stopPersonalVolumeEvent(event);
        _applyPersonalTrackSliderValue(trackSlider);
        return;
    }

    const playlistSlider = event.target.closest(".sos-personal-volume-slider");
    if (!playlistSlider) return;
    _stopPersonalVolumeEvent(event);
    _applyPersonalPlaylistSliderValue(playlistSlider);
}

function _handlePersonalTrackVolumeChange(event) {
    const slider = event.target.closest(".sos-personal-track-volume-slider");
    if (!slider) return;

    _stopPersonalVolumeEvent(event);
    _applyPersonalTrackSliderValue(slider);
    _persistPersonalTrackVolumeChange({
        playlistId: slider.dataset.playlistId,
        soundId: slider.dataset.soundId,
        value: _clampVolumeInput(slider.value, 1),
    });
}

function _handlePersonalPlaylistVolumeChange(event) {
    const slider = event.target.closest(".sos-personal-volume-slider");
    if (!slider) return;

    _stopPersonalVolumeEvent(event);
    _applyPersonalPlaylistSliderValue(slider);
    _persistPersonalPlaylistVolumeChange({
        playlistId: slider.dataset.playlistId,
        value: _clampVolumeInput(slider.value, 1),
    });
}

// Debounced per slider so two quick changes on different sliders both persist.
const _persistPersonalTrackVolumeChange = debounceByKey(async ({ playlistId, soundId, value } = {}) => {
    const playlist = game.playlists.get(playlistId);
    const sound = playlist?.sounds?.get(soundId);
    if (!sound || !Flags.isPersonalAudioMixEnabled()) return;

    debug(`[CurrentlyPlaying] Setting personal track volume for "${sound.name}" to ${value}`);
    try {
        await Flags.setPersonalTrackVolume(sound, value);
    } catch (err) {
        debug(`[CurrentlyPlaying] Failed to persist personal track volume for "${sound.name}":`, err?.message ?? err);
    }
}, 75, ({ playlistId, soundId }) => `${playlistId}:${soundId}`);

const _persistPersonalPlaylistVolumeChange = debounceByKey(async ({ playlistId, value } = {}) => {
    const playlist = game.playlists.get(playlistId);
    if (!playlist || !Flags.isPersonalAudioMixEnabled()) return;

    debug(`[CurrentlyPlaying] Setting personal playlist volume for "${playlist.name}" to ${value}`);
    try {
        await Flags.setPersonalPlaylistVolume(playlist, value);
        await Flags.clearPersonalTrackVolumesForPlaylist(playlist);
    } catch (err) {
        debug(`[CurrentlyPlaying] Failed to persist personal playlist volume for "${playlist.name}":`, err?.message ?? err);
    }
}, 75, ({ playlistId }) => String(playlistId));

function _attachPlaylistDirectoryWheelGuard(root) {
    const directoryList = root?.querySelector?.(PLAYLIST_SCROLL_TARGETS.directoryList);
    if (!directoryList) return;
    directoryList.removeEventListener("wheel", _handlePlaylistDirectoryWheel);
    directoryList.addEventListener("wheel", _handlePlaylistDirectoryWheel, { passive: false });
}

function _isVolumeWheelTarget(target) {
    if (!target?.closest) return false;
    return !!target.closest([
        ".sos-volume-col",
        ".sos-volume-row",
        "range-picker",
        'input[type="range"]',
        'input[type="number"]',
        ".sound-volume",
        ".sos-playlist-volume-slider",
        ".sos-personal-track-volume-slider",
        ".sos-personal-volume-slider",
    ].join(","));
}

function _pinWheelToScrollElement(event, scrollElement) {
    if (_isVolumeWheelTarget(event.target)) return;
    if (!scrollElement) return;

    const maxScroll = scrollElement.scrollHeight - scrollElement.clientHeight;
    if (maxScroll <= 1) return;

    let delta = Number(event.deltaY) || 0;
    if (event.deltaMode === 1) delta *= 16;
    else if (event.deltaMode === 2) delta *= scrollElement.clientHeight;
    if (!delta) return;

    const before = scrollElement.scrollTop;
    scrollElement.scrollTop = Math.max(0, Math.min(maxScroll, before + delta));

    event.stopPropagation();
    if (scrollElement.scrollTop !== before) {
        event.preventDefault();
        _rememberPlaylistDirectoryScroll(ui.playlists);
    }
}

function _handlePlaylistDirectoryWheel(event) {
    _pinWheelToScrollElement(event, event.currentTarget);
}

function _handleCurrentlyPlayingWheel(event) {
    const cp = event.currentTarget;
    const list = cp?.querySelector?.(":scope > .playlist-sounds.plain")
        ?? cp?.querySelector?.(".playlist-sounds.plain");
    _pinWheelToScrollElement(event, list);
}
