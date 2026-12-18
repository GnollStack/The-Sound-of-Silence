/**
 * @file settings.js
 * @description Registers The Sound of Silence module settings.
 */
import { AdvancedShuffle, SHUFFLE_PATTERNS } from "./advanced-shuffle.js";
import { LegacyLoopMigrationLauncher } from "./legacy-loop-migration.js";
import { debug, MODULE_ID } from "./utils.js";
import { PlaybackControllerConfig } from "./playback/controller-config.js";
import { Duck, DUCK_DEFAULTS } from "./volume/duck.js";

export function registerSettings({
  reconcileSoundscapeEngines,
} = {}) {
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

  // User documents are initialized after init. The login data already has the role.
  const role = game.data?.users?.find(user => user._id === game.userId)?.role;
  const gm = game.user?.isGM ?? (role >= CONST.USER_ROLES.ASSISTANT);
  game.settings.register(MODULE_ID, "trackVolumeDisplay", {
    name: "Track Volume Display",
    hint: "Choose how Track Volume appears in Currently Playing on this device. Classic puts it beside Playlist Volume when both are available. Hidden keeps the saved track level.",
    scope: "client",
    config: true,
    type: String,
    choices: {
      hidden: "Hidden",
      collapsible: "Collapsible",
      always: "Always Visible (Classic)",
    },
    default: gm ? "hidden" : "collapsible",
    onChange: () => ui.playlists?.render({ parts: ["playing"] }),
  });

  game.settings.register(MODULE_ID, "newTracksAtFullVolume", {
    name: "Add New Tracks at Full Volume",
    hint: "Tracks added to a playlist start at 100% instead of Foundry's default, so Playlist Volume alone sets how loud the playlist is. A playlist's own \"New Tracks Start At\" choice takes priority.",
    scope: "world",
    config: true,
    type: Boolean,
    default: false,
  });

  game.settings.register(MODULE_ID, "duckLevel", {
    name: "Duck: Music Level",
    hint: "How loud music stays for everyone while the GM's Duck switch is on, as a volume slider position: 0.4 is a slider at 40%, and 0 is silence. Only playlists on the Music channel are ducked.",
    scope: "world",
    config: true,
    type: Number,
    range: { min: 0, max: 1, step: 0.05 },
    default: DUCK_DEFAULTS.level,
    // A new level reaches music that is already ducked.
    onChange: () => Duck.apply(),
  });

  game.settings.register(MODULE_ID, "duckFadeMs", {
    name: "Duck: Fade Time (ms)",
    hint: "How long the music takes to drop when Duck is switched on, and to return when it is switched off.",
    scope: "world",
    config: true,
    type: Number,
    range: { min: 0, max: 5000, step: 50 },
    default: DUCK_DEFAULTS.fadeMs,
  });

  // Written by the GM's Duck button and key; every client follows it.
  game.settings.register(MODULE_ID, "duckActive", {
    name: "Duck Active",
    scope: "world",
    config: false,
    type: Boolean,
    default: false,
    onChange: () => Duck.apply(),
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
