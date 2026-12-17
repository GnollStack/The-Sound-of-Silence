/**
 * @file lifecycle.js
 * @description Registers init/ready lifecycle hooks and delegates feature hook setup.
 */
import { registerPlaylistSheetWrappers } from "../playlist-config.js";
import { registerSoundConfigWrappers } from "../sound-config.js";
import { registerCurrentlyPlaying } from "../currently-playing.js";
import { Integrations } from "../integrations.js";
import { API } from "../api.js";
import { registerSoundCacheHooks } from "../sound-cache.js";
import { registerPlaylistUiHooks } from "../playlist-ui.js";
import { registerSoundscapePreviewerHooks } from "../soundscape-previewer.js";
import { registerSettings } from "../settings.js";
import { debug, info, MODULE_ID, registerSequenceCleanupHooks } from "../utils.js";
import { cleanupPlaylistState } from "../state-manager.js";
import {
  bootstrapSilenceGapRecovery,
  registerSilenceRecoveryHooks,
} from "../silence.js";
import { registerFlagServiceHooks } from "../flag-service.js";
import { startPlaybackRecoveryWatchdog } from "../playback-recovery.js";
import { registerPlaybackClockCleanupHooks } from "../playback-clock.js";
import {
  bootstrapSoundscapeEngines,
  reconcileAllSoundscapeEngines,
  registerSoundscapePlaylistHooks,
  registerSoundscapeSoundHooks,
} from "../soundscape-orchestration.js";
import { registerPlaybackDocumentHooks } from "../playback/document-hooks.js";
import { registerVisibilityRecovery } from "../playback/visibility-recovery.js";
import { registerLoopReplicationHooks } from "../loop/loop-replication-hooks.js";
import {
  registerPlaylistAdvanceWrappers,
  registerPlaylistCommandWrappers,
} from "../playlist/playlist-command-wrappers.js";
import { registerTransitionReplicationHooks } from "../playlist/transition-replication-hooks.js";
import { registerSoundPlaybackWrappers } from "../playback/sound-wrappers.js";
import { registerCrossfadePreloadHooks } from "../playback/preload-coordinator.js";
import { registerShuffleHooks } from "../playlist/shuffle-hooks.js";
import { registerVolumeMigrationHooks } from "../volume/volume-migration.js";
import { registerPlaybackAuthorityHooks } from "../playback/authority-coordinator.js";
import { Mixer, registerMixerHooks } from "../volume/mixer.js";
import { bootstrapDuck, registerDuckKeybinding } from "../volume/duck.js";
import { registerVolumeApiHooks } from "../volume/volume-api.js";

export function registerLifecycleHooks() {
  Hooks.once("init", () => {
    info("Initializing...");

    // Detect conflicting playlist modules (informational; SoS still activates).
    Integrations.detect();
    registerSequenceCleanupHooks();
    registerPlaybackClockCleanupHooks();
    registerFlagServiceHooks();
    registerSoundCacheHooks();
    registerSettings({
      reconcileSoundscapeEngines: reconcileAllSoundscapeEngines,
    });
    registerDuckKeybinding();
    // Client diagnostics travel over Foundry's authenticated User queries.
    API._registerUserQueries();
  });

  Hooks.once("ready", () => {
    if (!game.modules.get("lib-wrapper")?.active) {
      ui.notifications.error(`${MODULE_ID} requires the libWrapper module.`);
      return;
    }

    API._initialize();
    const module = game.modules.get(MODULE_ID);
    if (module) {
      module.api = API;
    }
    // The personal mix was removed in 14.17.0; drop what it saved on this client.
    for (const key of ["personalPlaylistVolumeEnabled", "personalPlaylistVolumes", "personalTrackVolumes", "personalMixModel"]) {
      try {
        globalThis.localStorage?.removeItem(`${MODULE_ID}.${key}`);
      } catch (_) {
        // Storage can be unavailable; the stale keys are harmless.
      }
    }

    game.socket.on(
      `module.${MODULE_ID}`,
      (data, senderUserId) => API._handleSocketMessage(data, senderUserId)
    );

    Integrations.registerAudioGuards();

    registerSoundscapePreviewerHooks();
    registerSilenceRecoveryHooks();
    Hooks.on("deletePlaylist", (playlist) => {
      cleanupPlaylistState(playlist, {
        cleanSilence: true,
        cleanCrossfade: true,
        cleanLoopers: true,
        cleanSoundscape: true,
        allowFadeOut: false,
        final: true,
      }).catch((err) =>
        debug(`[State] Failed final cleanup for deleted playlist "${playlist?.name}":`, err?.message ?? err)
      );
    });
    registerPlaylistSheetWrappers();
    registerSoundConfigWrappers();
    registerPlaylistUiHooks();
    registerCurrentlyPlaying();
    startPlaybackRecoveryWatchdog();

    registerPlaybackDocumentHooks();
    registerCrossfadePreloadHooks();
    bootstrapSoundscapeEngines();
    registerVisibilityRecovery();
    registerLoopReplicationHooks();
    registerSoundscapeSoundHooks();

    registerPlaylistCommandWrappers();
    registerTransitionReplicationHooks();
    registerPlaylistAdvanceWrappers();
    registerSoundPlaybackWrappers();
    registerMixerHooks();
    registerVolumeApiHooks();
    // Media that started before the play wrapper existed is routed now.
    Mixer.sweep("ready");
    // A client that joins while the GM's Duck is on starts ducked.
    bootstrapDuck();
    registerShuffleHooks();
    registerSoundscapePlaylistHooks();
    registerPlaybackAuthorityHooks();
    registerVolumeMigrationHooks();
    bootstrapSilenceGapRecovery().catch((err) =>
      debug("[Silence] Ready recovery failed:", err?.message ?? err)
    );
  });
}
