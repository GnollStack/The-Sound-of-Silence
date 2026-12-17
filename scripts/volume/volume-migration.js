/**
 * @file volume-migration.js
 * @description Converts playlists from volume normalization to Playlist Volume,
 * and gives new tracks the playlist's starting volume.
 */
import { planVolumeMigration } from "../core-helpers.js";
import { Flags } from "../flag-service.js";
import { MODULE_ID, PlaylistActionAuthority, debug } from "../utils.js";

const inFlight = new Set();

/**
 * Convert one playlist if it still uses normalization. Only the playback
 * controller writes, and only while the playlist is silent: the track volumes
 * and the playlist level change in one update, and a playing track would ramp
 * between the two.
 * @param {Playlist} playlist
 * @param {string} [reason]
 * @returns {Promise<boolean>} Whether the playlist was converted.
 */
export async function migratePlaylistVolume(playlist, reason = "check") {
  if (!playlist?.id || playlist.pack || !playlist.isOwner) return false;
  if (!Flags.isLegacyNormalized(playlist) || inFlight.has(playlist.id)) return false;
  if (!PlaylistActionAuthority.isAuthorizedGM()) return false;
  if (playlist.playing || playlist.sounds.some((sound) => sound.playing)) return false;

  const plan = planVolumeMigration({
    enabled: true,
    normalizedVolume: Flags.getPlaylistFlag(playlist, "normalizedVolume"),
    sounds: playlist.sounds.map((sound) => ({
      id: sound.id,
      volume: sound.volume,
      isSilenceGap: Flags.getSoundFlag(sound, "isSilenceGap"),
      allowVolumeOverride: Flags.getSoundFlag(sound, "allowVolumeOverride"),
      normalizedVolumeOverride: Flags.getSoundFlag(sound, "normalizedVolumeOverride"),
    })),
    toGain: foundry.audio.AudioHelper.inputToVolume,
  });
  if (!plan) return false;

  inFlight.add(playlist.id);
  try {
    await playlist.update({
      flags: {
        [MODULE_ID]: {
          volumeNormalizationEnabled: false,
          playlistVolume: plan.playlistVolume,
          newTrackVolume: plan.newTrackVolume,
        },
      },
      sounds: plan.sounds.map((sound) => ({
        _id: sound.id,
        volume: sound.volume,
        flags: { [MODULE_ID]: { normalizedVolumeOverride: null } },
      })),
    });
    debug(`[Volume] Converted "${playlist.name}" to Playlist Volume ${Math.round(plan.playlistVolume * 100)}% (${reason}).`);
    return true;
  } catch (err) {
    debug(`[Volume] Could not convert "${playlist.name}":`, err?.message ?? err);
    return false;
  } finally {
    inFlight.delete(playlist.id);
  }
}

/**
 * Convert every world playlist that is ready for it.
 * @param {string} [reason]
 * @returns {Promise<number>} How many playlists were converted.
 */
export async function migrateAllPlaylistVolumes(reason = "check") {
  let converted = 0;
  for (const playlist of game.playlists ?? []) {
    if (await migratePlaylistVolume(playlist, reason)) converted += 1;
  }
  return converted;
}

/**
 * The volume a new track gets when its creation data names none: the
 * playlist's own starting volume, else full when the world setting asks for
 * it, else Foundry's default.
 * @param {PlaylistSound} document The document about to be created.
 * @param {object} data Its creation data.
 */
export function applyNewTrackVolume(document, data) {
  if (Object.prototype.hasOwnProperty.call(data ?? {}, "volume")) return;
  if (data?.flags?.[MODULE_ID]?.isSilenceGap) return;
  const playlist = document?.parent;
  if (!playlist) return;

  let position = Flags.getPlaylistFlag(playlist, "newTrackVolume");
  if (position === null || position === undefined) {
    position = game.settings.get(MODULE_ID, "newTracksAtFullVolume") === true ? 1 : null;
  }
  if (position === null) return;
  document.updateSource({ volume: foundry.audio.AudioHelper.inputToVolume(position) });
}

export function registerVolumeMigrationHooks() {
  const convert = (reason) => (playlist) => {
    migratePlaylistVolume(playlist, reason).catch((err) =>
      debug(`[Volume] Conversion failed for "${playlist?.name}":`, err?.message ?? err)
    );
  };
  Hooks.on("updatePlaylist", convert("stopped"));
  Hooks.on("createPlaylist", convert("created"));
  Hooks.on(`${MODULE_ID}.playbackAuthorityChanged`, () => {
    migrateAllPlaylistVolumes("controller changed").catch(() => {});
  });
  Hooks.on("preCreatePlaylistSound", applyNewTrackVolume);

  migrateAllPlaylistVolumes("ready").catch((err) =>
    debug("[Volume] Conversion at ready failed:", err?.message ?? err)
  );
}
