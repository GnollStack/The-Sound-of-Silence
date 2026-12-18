/**
 * @file volume-controls.js
 * @description Keeps the visible Track and Playlist Volume sliders in step with their documents.
 */
import { formatVolumePercent } from "../core-helpers.js";
import { Flags } from "../flag-service.js";
import { debug } from "../utils.js";

const PERSONAL_HINT = "These sliders adjust what you hear without affecting other players.";

/** Add help to the native channel header and each shared volume label, including popouts. */
export function attachVolumeHints(root) {
  const header = root.querySelector(".global-volume .playlist-header");
  if (header) addVolumeHint(header, PERSONAL_HINT);
  for (const label of root.querySelectorAll("[data-sos-volume-hint]")) {
    addVolumeHint(label, label.dataset.sosVolumeHint);
  }
}

function addVolumeHint(parent, text) {
  if (parent.querySelector(".sos-volume-info")) return;
  const button = parent.ownerDocument.createElement("button");
  button.type = "button";
  button.className = "inline-control icon fa-solid fa-circle-info sos-volume-info";
  button.setAttribute("aria-label", text);
  button.dataset.tooltip = "";
  // Foundry handles pointer hover. Also expose the hint to keyboard and touch users.
  const show = () => {
    if (game.tooltip.element !== button) game.tooltip.activate(button);
  };
  button.addEventListener("focus", show);
  button.addEventListener("click", event => {
    event.stopPropagation(); // The channel header also toggles the slider panel.
    show();
  });
  button.addEventListener("blur", () => {
    if (game.tooltip.element === button) game.tooltip.deactivate();
  });
  parent.append(button);
}

function _cssAttrSelector(attribute, value) {
  const text = String(value ?? "");
  const escaped = globalThis.CSS?.escape
    ? CSS.escape(text)
    : text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `[${attribute}="${escaped}"]`;
}

function _soundVolumeInputValue(soundDoc) {
  const volume = Number(soundDoc?.volume);
  if (!Number.isFinite(volume)) return null;
  const converted = foundry.audio.AudioHelper.volumeToInput(volume);
  return Number.isFinite(converted) ? converted : volume;
}

/**
 * Assign a range-picker value without re-entering the volume handlers.
 * Foundry's form element setter dispatches bubbling `input` and `change`
 * events for programmatic assignments too. Left alone, a document volume
 * update would echo into Foundry's slider handler, which fades the live
 * media through any active module curve and rewrites the document with a
 * rounded value.
 * @param {HTMLElement} rangePicker
 * @param {number} value
 */
export function setRangePickerValueSilently(rangePicker, value) {
  if (!rangePicker) return;
  const swallow = (event) => {
    event.stopPropagation();
    event.stopImmediatePropagation?.();
  };
  const names = ["input", "change"];
  for (const name of names) rangePicker.addEventListener?.(name, swallow, { capture: true });
  try {
    rangePicker.value = value;
  } finally {
    for (const name of names) rangePicker.removeEventListener?.(name, swallow, { capture: true });
  }
}

/**
 * Write the percent readout that sits beside a slider in its volume column.
 * @param {HTMLElement} rangePicker
 * @param {number} value Slider position, 0-1.
 */
export function syncVolumeReadout(rangePicker, value) {
  const readout = rangePicker?.closest?.(".sos-volume-col")?.querySelector?.(".sos-vol-percent");
  if (!readout || !Number.isFinite(value)) return;
  const percent = formatVolumePercent(value);
  rangePicker.setAttribute?.("aria-valuetext", percent);
  readout.value = percent.slice(0, -1);
}

// Setting the picker fires Foundry's usual input/change events, including the
// ownership check for shared track edits. Invalid entries never change audio.
export function commitVolumePercent(event) {
  const input = event.target;
  if (!input.matches?.(".sos-vol-percent") || input.disabled) return;
  const picker = input.closest(".sos-volume-col")?.querySelector("range-picker");
  if (!picker || picker.disabled) return;
  if (input.validity.valid && Number.isFinite(input.valueAsNumber)) {
    picker.value = input.valueAsNumber / 100;
  }
  syncVolumeReadout(picker, Number(picker.value));
}

// Foundry 14 uses a 0.05 step in the playlist sidebar. Keep 0.01 for drag,
// keyboard and typed edits, and consume the wheel before Foundry steps it again.
export function handleVolumeWheel(event) {
  const input = event.target;
  if (!input.matches?.('.sos-volume-col range-picker input[type="range"]')) return false;
  const picker = input.closest("range-picker");
  if (!picker || picker.disabled || input.disabled || input.readOnly || !event.deltaY) return false;

  event.preventDefault();
  event.stopPropagation();
  const current = Math.round(input.valueAsNumber * 100);
  const next = Math.max(0, Math.min(100, current - 5 * Math.sign(event.deltaY)));
  if (next !== current) picker.value = next / 100;
  return true;
}

export function handleVolumeKey(event) {
  const input = event.target;
  if (!input.matches?.(".sos-vol-percent") || !["Enter", "Escape"].includes(event.key)) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.key === "Escape") {
    const picker = input.closest(".sos-volume-col")?.querySelector("range-picker");
    if (picker) syncVolumeReadout(picker, Number(picker.value));
  }
  input.blur();
}

function _setRangePickerValue(rangePicker, value) {
  if (!rangePicker || !Number.isFinite(value)) return false;
  syncVolumeReadout(rangePicker, value);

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

export function syncSoundVolumeControls(soundDoc, reason = "volume update") {
  const value = _soundVolumeInputValue(soundDoc);
  if (!Number.isFinite(value)) return;

  const selectors = [
    `.sound${_cssAttrSelector("data-sound-id", soundDoc.id)}`,
    `.sound${_cssAttrSelector("data-document-id", soundDoc.id)}`,
    `.sound${_cssAttrSelector("data-entry-id", soundDoc.id)}`,
  ];

  let updated = 0;
  const rows = document.querySelectorAll(selectors.join(","));
  for (const row of rows) {
    for (const control of row.querySelectorAll("range-picker.sound-volume, input.sound-volume")) {
      if (_setRangePickerValue(control, value)) updated += 1;
    }
  }

  if (updated) {
    debug(`[Volume] Synced ${updated} visible volume control(s) for "${soundDoc.name}" (${reason}).`);
  }
}

export function syncEmbeddedSoundVolumeControls(playlist, changes, reason = "embedded volume update") {
  if (!Array.isArray(changes?.sounds)) return;

  for (const soundChange of changes.sounds) {
    if (!Object.prototype.hasOwnProperty.call(soundChange ?? {}, "volume")) continue;
    const soundDoc = playlist?.sounds?.get(soundChange._id);
    if (soundDoc) syncSoundVolumeControls(soundDoc, reason);
  }
}

export function syncPlaylistVolumeControls(playlist, reason = "playlist volume update") {
  const value = Number(Flags.getPlaylistFlag(playlist, "playlistVolume"));
  if (!Number.isFinite(value)) return;

  const playlistSelector = _cssAttrSelector("data-playlist-id", playlist.id);
  const selectors = [
    `.sos-playlist-volume-slider${playlistSelector}`,
    `.sos-playlist-volume-col${playlistSelector} .sos-playlist-volume-slider`,
  ];

  let updated = 0;
  for (const control of document.querySelectorAll(selectors.join(","))) {
    if (_setRangePickerValue(control, value)) updated += 1;
  }

  if (updated) {
    debug(`[Volume] Synced ${updated} visible playlist volume control(s) for "${playlist.name}" (${reason}).`);
  }
}

