import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const { registerSettings } = await import("../scripts/settings.js");

test("Currently Playing has no manual ducking controls", async () => {
  for (const file of ["templates/currently-playing.hbs", "scripts/currently-playing.js", "scripts/bootstrap/lifecycle.js"]) {
    const source = await readFile(new URL(`../${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /toggleDuck|sosDuck|bootstrapDuck|registerDuckKeybinding|Lower Music|Restore Music/);
  }
});

test("Track Volume Display defaults by role at init and refreshes only the playing panel", (t) => {
  const { user, settings: originalSettings } = game;
  t.after(() => Object.assign(game, { user, settings: originalSettings }));
  game.settings = {};
  const original = { roles: CONST.USER_ROLES, data: game.data, userId: game.userId, playlists: ui.playlists };
  t.after(() => {
    CONST.USER_ROLES = original.roles;
    game.data = original.data;
    game.userId = original.userId;
    ui.playlists = original.playlists;
  });
  CONST.USER_ROLES = { ASSISTANT: 3 };
  game.user = null;
  game.userId = "test";
  const renders = [];
  ui.playlists = { render: options => renders.push(options) };
  const settings = new Map();
  game.settings.register = (_, key, config) => settings.set(key, config);
  game.settings.registerMenu = () => {};
  for (const role of [1, 2, 3, 4]) {
    game.data = { users: [{ _id: "test", role }] };
    registerSettings();
    assert.deepEqual([...settings.keys()].filter(key => /duck/i.test(key)), []);
    const setting = settings.get("trackVolumeDisplay");
    assert.equal(setting.scope, "client");
    assert.equal(setting.default, role >= 3 ? "hidden" : "collapsible");
    assert.deepEqual(Object.keys(setting.choices), ["hidden", "collapsible", "always"]);
  }
  settings.get("trackVolumeDisplay").onChange("always");
  assert.deepEqual(renders, [{ parts: ["playing"] }]);
});
