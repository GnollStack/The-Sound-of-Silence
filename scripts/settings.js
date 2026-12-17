/**
 * @file settings.js
 * @description Registers The Sound of Silence module settings.
 */
import { AdvancedShuffle, SHUFFLE_PATTERNS } from "./advanced-shuffle.js";
import { LegacyLoopMigrationLauncher } from "./legacy-loop-migration.js";
import { debug, MODULE_ID } from "./utils.js";
import { PlaybackControllerConfig } from "./playback/controller-config.js";

export function registerSettings({
  applyPersonalPlaylistVolumesToActiveSounds,
  reconcileSoundscapeEngines,
} = {}) {
  const applyPersonalMix = () => {
    applyPersonalPlaylistVolumesToActiveSounds?.();
  };

  game.settings.register(MODULE_ID, "playbackControllerPolicy", {
    name: "Playback Controller Policy",
    scope: "world",
    config: false,
    type: Object,
    default: { preferredUserId: null, excludedUserIds: [] },
    onChange: () => Hooks.callAll(`${MODULE_ID}.playbackControllerPolicyChanged`),
  });
  game.settings.registerMenu(MODULE_ID, "playbackControllerConfig", {
    name: "Playback Controller",
    label: "Configure Playback Controller",
    hint: "Prefer a GM or co-GM for automatic playback and exclude automation accounts. Only full Gamemasters can configure this.",
    icon: "fas fa-headphones",
    restricted: true,
    type: PlaybackControllerConfig,
  });

  game.settings.register(MODULE_ID, "debug", {
    name: "Enable Debug Logging",
    hint: "Advanced troubleshooting logs for Sound of Silence. Leave this disabled unless you are intentionally debugging or testing this module.",
    scope: "client",
    config: true,
    type: Boolean,
    default: false,
  });

  game.settings.register(MODULE_ID, "debugCurrentlyPlayingTimestamps", {
    name: "Trace Currently Playing Timers",
    hint: "Log detailed Currently Playing timer sources and DOM writes on every client. Enable only while diagnosing timer flicker or duration drift.",
    scope: "world",
    config: true,
    type: Boolean,
    default: false,
  });

  game.settings.register(MODULE_ID, "enableMcpDiagnostics", {
    name: "Enable MCP Diagnostics",
    hint: "Advanced GM-only diagnostics, including confirmed test automation. Leave this disabled during normal play unless you are intentionally debugging or testing this module.",
    scope: "world",
    config: true,
    type: Boolean,
    default: false,
  });

  game.settings.registerMenu(MODULE_ID, "legacyLoopMigration", {
    name: "Migrate Legacy Internal Loops",
    label: "Migrate Legacy Loops",
    hint: "GM maintenance tool that permanently upgrades old internal-loop flags on playlist sounds to the current segment-based format.",
    icon: "fas fa-database",
    restricted: true,
    type: LegacyLoopMigrationLauncher,
  });

  game.settings.register(MODULE_ID, "newTracksAtFullVolume", {
    name: "Add New Tracks at Full Volume",
    hint: "Tracks added to a playlist start at 100% instead of Foundry's default, so Playlist Volume alone sets how loud the playlist is. A playlist's own \"New Tracks Start At\" choice takes priority.",
    scope: "world",
    config: true,
    type: Boolean,
    default: false,
  });

  game.settings.register(MODULE_ID, "personalPlaylistVolumeEnabled", {
    name: "Use Personal Audio Mix",
    hint: "For players: scale the GM's mix on this client with your own Track and Playlist Volume sliders. 100% plays a track exactly as the GM mixed it, and GM volume changes and fades still reach you.",
    scope: "client",
    config: true,
    type: Boolean,
    default: false,
    onChange: () => {
      applyPersonalMix();
      ui.playlists?.render({ parts: ["playing"] });
    },
  });

  game.settings.register(MODULE_ID, "personalPlaylistVolumes", {
    name: "Personal Playlist Volumes",
    hint: "Client-local per-playlist Sound of Silence volume slider values.",
    scope: "client",
    config: false,
    type: Object,
    default: {},
    onChange: applyPersonalMix,
  });

  game.settings.register(MODULE_ID, "personalTrackVolumes", {
    name: "Personal Track Volumes",
    hint: "Client-local per-track Sound of Silence volume slider values.",
    scope: "client",
    config: false,
    type: Object,
    default: {},
    onChange: applyPersonalMix,
  });

  game.settings.register(MODULE_ID, "personalMixModel", {
    name: "Personal Mix Model",
    hint: "Internal: which personal mix model this client's saved slider values use. 1 means factors on the GM's mix.",
    scope: "client",
    config: false,
    type: Number,
    default: 0,
  });

  game.settings.register(MODULE_ID, "soundscapeProceduralSyncEnabled", {
    name: "Sync Soundscape Procedural Events",
    hint: "Follow GM-authored soundscape one-shot timing and playback recipes. Disable to use local procedural ambience timing on this client.",
    scope: "client",
    config: true,
    type: Boolean,
    default: true,
    onChange: () => {
      reconcileSoundscapeEngines?.("procedural sync preference changed");
    },
  });

  game.settings.register(MODULE_ID, "shufflePattern", {
    name: "Advanced Shuffle Pattern",
    hint: "Choose how shuffle mode works. Exhaustive ensures all tracks play once before repeating. Weighted Random favors tracks that haven't played recently. Round-Robin ensures even distribution across all tracks over time.",
    scope: "world",
    config: true,
    type: String,
    choices: {
      [SHUFFLE_PATTERNS.FOUNDRY_DEFAULT]:
        "Foundry Default (Random with possible repeats)",
      [SHUFFLE_PATTERNS.EXHAUSTIVE]:
        "Exhaustive (No repeats until all tracks played)",
      [SHUFFLE_PATTERNS.WEIGHTED_RANDOM]:
        "Weighted Random (Favor less-recently-played tracks)",
      [SHUFFLE_PATTERNS.ROUND_ROBIN]:
        "Round-Robin (Strictly even distribution)",
    },
    default: SHUFFLE_PATTERNS.FOUNDRY_DEFAULT,
    onChange: () => {
      // Clear all shuffle states when pattern changes globally.
      game.playlists.forEach((playlist) => {
        if (playlist.mode === CONST.PLAYLIST_MODES.SHUFFLE) {
          AdvancedShuffle.reset(playlist);
          debug(
            `[Shuffle] Reset state for "${playlist.name}" due to pattern change`
          );
        }
      });
      ui.notifications.info(
        "Advanced Shuffle pattern changed. All shuffle playlists have been reset."
      );
    },
  });

  game.settings.register(MODULE_ID, "fadeInCurveType", {
    name: "Fade-In Curve Type",
    hint: "Controls the volume curve shape for fade-ins. Logarithmic (default) sounds perceptually linear. Linear is a straight volume ramp. S-Curve eases in and out smoothly. Steep front-loads the volume change for a more dramatic effect.",
    scope: "world",
    config: true,
    type: String,
    choices: {
      "logarithmic": "Logarithmic (Default)",
      "linear": "Linear",
      "s-curve": "S-Curve (Smooth ease in/out)",
      "steep": "Steep (Fast attack)",
    },
    default: "logarithmic",
  });

  game.settings.register(MODULE_ID, "fadeOutCurveType", {
    name: "Fade-Out Curve Type",
    hint: "Controls the volume curve shape for fade-outs. Logarithmic (default) sounds perceptually linear. Linear is a straight volume ramp. S-Curve eases in and out smoothly. Steep front-loads the volume change for a more dramatic effect.",
    scope: "world",
    config: true,
    type: String,
    choices: {
      "logarithmic": "Logarithmic (Default)",
      "linear": "Linear",
      "s-curve": "S-Curve (Smooth ease in/out)",
      "steep": "Steep (Fast attack)",
    },
    default: "logarithmic",
  });
}
