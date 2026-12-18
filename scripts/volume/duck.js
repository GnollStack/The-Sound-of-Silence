/**
 * @file duck.js
 * @description The GM's Duck switch. The hidden world setting `duckActive` is
 * the shared state: the GM's button and key write it, and every client holds or
 * releases the mixer's "gm" duck when it changes.
 */
import { normalizeDuckSettings } from "../core-helpers.js";
import { MODULE_ID, debug } from "../utils.js";
import { Mixer } from "./mixer.js";

/** The mixer hold that belongs to the GM's switch. */
export const GM_DUCK_KEY = "gm";
/** Level is a slider position, like Playlist Volume; 0.4 is about -12 dB. */
export const DUCK_DEFAULTS = Object.freeze({ level: 0.4, fadeMs: 500 });

const TOGGLE_SELECTOR = '[data-sos-action="toggleDuck"]';
const LABEL_OFF = "Lower Music for everyone while you speak";
const LABEL_ON = "Music is lowered for everyone. Restore Music to its previous level.";

function readSetting(key) {
  try {
    return game.settings.get(MODULE_ID, key);
  } catch (_) {
    // Not registered yet.
    return undefined;
  }
}

// Foundry sets hidden on the whole widget after its last track stops.
// Reconcile on both directory renders and Duck changes (including the key).
export function syncPlayingVisibility(panel, hasSounds, canRestore) {
  panel.classList.toggle("sos-no-sounds", !hasSounds);
  panel.hidden = !hasSounds && !canRestore;
}

function syncControls(control) {
  const buttons = globalThis.document?.querySelectorAll?.(TOGGLE_SELECTOR) ?? [];
  for (const button of buttons) {
    button.classList.toggle("active", control.active);
    button.setAttribute("aria-pressed", String(control.active));
    button.setAttribute("aria-label", control.label);
    const panel = button.closest(".currently-playing");
    if (panel?.classList.contains("sos-no-sounds")) syncPlayingVisibility(panel, false, control.active);
  }
}

export const Duck = {
  /** @returns {boolean} Whether the GM's Duck switch is on. */
  isActive() {
    return readSetting("duckActive") === true;
  },

  /** @returns {{level: number, fadeMs: number}} Level as a slider position, 0-1. */
  settings() {
    return normalizeDuckSettings(
      { level: readSetting("duckLevel"), fadeMs: readSetting("duckFadeMs") },
      DUCK_DEFAULTS
    );
  },

  /** @returns {boolean} Whether this user may switch Duck. */
  canControl() {
    return game.user?.isGM === true;
  },

  /** State of the header button, for the template and for updates in place. */
  control() {
    const active = this.isActive();
    return { show: this.canControl(), active, label: active ? LABEL_ON : LABEL_OFF };
  },

  /**
   * Switch Duck for every client. Only a GM can.
   * @param {boolean} active
   * @returns {Promise<boolean>} The state after the call.
   */
  async set(active) {
    if (!this.canControl()) return this.isActive();
    const next = active === true;
    if (next !== this.isActive()) await game.settings.set(MODULE_ID, "duckActive", next);
    return next;
  },

  /** @returns {Promise<boolean>} The state after the call. */
  toggle() {
    return this.set(!this.isActive());
  },

  /**
   * Bring this client's mixer in line with the world settings.
   * @param {object} [options]
   * @param {boolean} [options.immediate=false] Skip the fade, for a client that is loading.
   * @returns {number} The duck gain now in effect.
   */
  apply({ immediate = false } = {}) {
    const control = this.control();
    const { level, fadeMs } = this.settings();
    const ramp = immediate ? 0 : fadeMs;

    let gain = Mixer.duck.level();
    if (control.active) {
      gain = Mixer.duck.hold(GM_DUCK_KEY, {
        level: foundry.audio.AudioHelper.inputToVolume(level),
        fadeMs: ramp,
      });
    } else if (Mixer.duck.holds().includes(GM_DUCK_KEY)) {
      gain = Mixer.duck.release(GM_DUCK_KEY, { fadeMs: ramp });
    }

    syncControls(control);
    debug(`[Duck] ${control.active ? "On" : "Off"}: gain ${gain.toFixed(3)} over ${ramp} ms.`);
    return gain;
  },
};

/**
 * Register the Duck key. It has no default key; a GM assigns one in Configure
 * Controls. Foundry requires keybindings to be registered during `init`.
 */
export function registerDuckKeybinding() {
  game.keybindings.register(MODULE_ID, "toggleDuck", {
    name: "Duck Music",
    hint: "Lower the music for everyone, and press again to bring it back. Set the level and fade time in the module settings.",
    editable: [],
    restricted: true,
    onDown: () => {
      Duck.toggle()
        .then((active) => ui.notifications?.info(active ? "Music ducked for everyone." : "Music restored.", { console: false }))
        .catch((err) => debug("[Duck] Could not switch Duck:", err?.message ?? err));
      return true;
    },
  });
}

/**
 * Apply the saved state when this client loads, without a fade, and remind a
 * GM who left Duck on in an earlier session why the music is quiet.
 */
export function bootstrapDuck() {
  Duck.apply({ immediate: true });
  if (Duck.isActive() && Duck.canControl()) {
    ui.notifications?.info("Music is ducked. Choose Restore Music in Currently Playing or use the Duck Music key.");
  }
}
