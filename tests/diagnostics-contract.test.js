import test from "node:test";
import assert from "node:assert/strict";
const { createSoundOfSilenceDiagnostics } = await import("../scripts/diagnostics.js");
const { API } = await import("../scripts/api.js");
const { USER_QUERIES } = await import("../scripts/utils.js");

function harness(t) {
  const previous = { game: globalThis.game, CONFIG: globalThis.CONFIG };
  const user = { id: "testGm", active: true, isGM: true };
  const users = Object.assign([user], { get: id => users.find(u => u.id === id) });
  const values = { debug: true, enableMcpDiagnostics: true, personalTrackVolumes: { privateId: 0.7 },
    personalPlaylistVolumes: { privateId: 0.8 } };
  const events = [], writes = [];
  t.mock.method(console, "info", line => events.push(line));
  globalThis.game = { users, user, playlists: [], settings: {
    get: (m, k) => values[k],
    set: async (m, k, v) => { writes.push([m, k, v]); values[k] = v; },
  } };
  globalThis.CONFIG = { queries: Object.fromEntries(Object.values(USER_QUERIES).map(k => [k, () => {}])) };
  t.after(() => Object.assign(globalThis, previous));
  const api = { _isRemoteDiagnosticsGateOpen: () => true, _resolveActiveGMUser: id => users.get(id) ?? null };
  api.diagnostics = createSoundOfSilenceDiagnostics(api);
  return { events, writes, api, actions: api.diagnostics.actions, values };
}

test("identified playback smoke returns the exact ID and one event even on failures", async t => {
  const { events, api, actions, writes } = harness(t);
  const legacy = await actions.runSmokeTests();
  assert.equal(legacy.success, true, JSON.stringify(legacy.tests.filter(c => !c.pass)));
  assert.deepEqual(events, []);
  const key = "A_1-".padEnd(80, "x");
  const a = await actions.runSmokeTests({ runId: key });
  assert.equal(a.runId, key);
  assert.equal(a.success, true);
  api._isRemoteDiagnosticsGateOpen = () => false;
  const b = await actions.runSmokeTests({ runId: "controlled" });
  assert.equal(b.runId, "controlled");
  assert.equal(b.success, false);
  Object.defineProperty(game, "playlists", { get() { throw Error("private detail"); } });
  const c = await actions.runSmokeTests({ runId: "exception" });
  assert.equal(c.runId, "exception");
  assert.equal(c.status, "error");
  assert.deepEqual(events, [key + " | passed", "controlled | failed", "exception | error"]
    .map(tail => "the-sound-of-silence | runSmokeTests | " + tail));
  assert.doesNotMatch(JSON.stringify(c), /private detail/);
  assert.deepEqual(writes, []);
});

test("invalid smoke IDs never reach playback inspection or event logging", async t => {
  const { actions, events } = harness(t);
  let reads = 0;
  Object.defineProperty(game, "playlists", { get() { reads++; return []; } });
  for (const runId of [null, "", false, 3, ["x"], {}, " bad", "a/b", "a".repeat(81)]) {
    const r = await actions.runSmokeTests({ runId });
    assert.equal(r.success, false);
    assert.equal(r.runId, undefined);
  }
  assert.equal(reads, 0);
  assert.deepEqual(events, []);
});

test("remote query and local action gates require affirmative active GM state", async t => {
  const { actions, values, events, writes } = harness(t);
  delete game.user.active;
  assert.equal(API._resolveActiveGMUser(game.user.id), null);
  assert.throws(() => actions.runSmokeTests({ runId: "no" }), /unavailable/);
  await assert.rejects(API._answerClientSettingQuery({ key: "soundscapeProceduralSyncEnabled", value: true }, { user: game.user }), /active GM/);
  game.user.active = true;
  values.enableMcpDiagnostics = "false";
  assert.equal(API._isRemoteDiagnosticsGateOpen(), false);
  const refused = await API._answerClientSettingQuery({ key: "soundscapeProceduralSyncEnabled", value: true }, { user: game.user });
  assert.equal(refused.success, false);
  assert.deepEqual(events, []);
  assert.deepEqual(writes, []);
});

test("client evidence excludes per-track preferences and private transport and audio labels", t => {
  const { api } = harness(t);
  api._gatherLocalDiagnostics = () => ({
    client: { userId: "u", socketId: "privateSocket" },
    playingSounds: [{ playlistId: "list", soundId: "track", soundName: "privateName" }],
    personalAudioMix: { enabled: true, trackOverrideCount: 1 }, soundscapes: [],
  });
  const result = api.diagnostics.clientEvidence();
  assert.equal(result.success, true);
  assert.doesNotMatch(JSON.stringify(result), /privateId|privateName|privateSocket/);
  assert.equal(result.moduleState.personalAudioMix.trackOverrideCount, 1);
});

test("client evidence enforces the UTF-8 byte limit after reducing an oversized projection", t => {
  const { api } = harness(t);
  api._gatherLocalDiagnostics = () => ({
    client: { userId: "u" }, audio: { note: "測".repeat(7000) },
    playingSounds: [], soundscapes: [], personalAudioMix: {},
  });
  const result = api.diagnostics.clientEvidence();
  assert.equal(result.success, false);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 16000);
});

function fixtures(t) {
  const { actions } = harness(t);
  game.world = { id: "mcp-audio" };
  const removed = [];
  const group = (kind) => Object.assign([], {
    add(name, runId) {
      const record = { kind, runId, worldId: game.world.id, scenario: "test", fixtureName: name };
      const doc = {
        id: name, name, type: "Playlist", sounds: [], getFlag: () => record,
        delete: async () => { removed.push(name); this.splice(this.indexOf(doc), 1); },
      };
      this.push(doc);
      return doc;
    },
  });
  game.playlists = group("playlist");
  game.folders = group("folder");
  const clean = runId => actions.cleanupPlaybackFixtures({ confirmMutation: true, stopFirst: false, runId });
  return { removed, clean };
}

test("a scoped cleanup leaves an empty pre-existing folder and rejects blank IDs", async t => {
  const { removed, clean } = fixtures(t);
  game.folders.add("SoS MCP Test -Automation Fixtures", null);
  const result = await clean("new");
  assert.equal(result.foldersDeleted, 0);
  assert.deepEqual(removed, []);
  for (const id of [" ", null, 0, " new "]) await assert.rejects(clean(id), /runId/);
});

test("a deletion veto prevents false success and leaves the folder", async t => {
  const { removed, clean } = fixtures(t);
  const playlist = game.playlists.add("SoS MCP Test -test veto", "veto");
  playlist.delete = async () => {};
  await assert.rejects(clean("veto"), /refused/);
  assert.deepEqual(removed, []);
});

test("preflight catches foreign embedded sounds and renamed fixtures before deletion", async t => {
  const { removed, clean } = fixtures(t);
  game.playlists.add("SoS MCP Test -test mine", "mine");
  const second = game.playlists.add("SoS MCP Test -other mine", "mine");
  second.sounds.push({ name: "foreign", getFlag: () => null });
  await assert.rejects(clean("mine"), /ownership/);
  second.sounds.length = 0;
  second.name += " external";
  await assert.rejects(clean("mine"), /ownership/);
  assert.deepEqual(removed, []);
});

test("cleanup removes only the currently marked run and can resume partial deletion", async t => {
  const { removed, clean } = fixtures(t);
  game.playlists.add("SoS MCP Test -test other", "other");
  const mine = game.playlists.add("SoS MCP Test -test mine", "mine");
  game.folders.add("SoS MCP Test -Automation Fixtures mine", "mine");
  const result = await clean("mine");
  assert.equal(result.playlistsDeleted, 1);
  assert.equal(result.foldersDeleted, 1);
  assert.deepEqual(removed, [mine.name, "SoS MCP Test -Automation Fixtures mine"]);
  assert.equal((await clean("mine")).playlistsDeleted, 0);
  assert.equal(game.playlists.length, 1);
});

test("the known loop sub-fixture accepts its own parent sound marker only", async t => {
  const { clean } = fixtures(t);
  const playlist = game.playlists.add("SoS MCP Test -loopWithin-retire parent", "parent");
  playlist.getFlag().scenario = "loopWithin-retire";
  const marker = { ...playlist.getFlag(), kind: "sound", scenario: "crossfade", fixtureName: "Test" };
  playlist.sounds.push({ name: "Test", getFlag: () => marker });
  await assert.rejects(clean("parent"), /ownership/);
  marker.scenario = "loopWithin";
  assert.equal((await clean("parent")).playlistsDeleted, 1);
});
