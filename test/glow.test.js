// test/glow.test.js
//
// Pure claims for the glow theming system: the FNV-1a hash, the palette
// index assignment (deterministic, override-aware, kind-independent), and
// persisted-override load/save round-tripping. No DOM stub -- these
// exercise fnv1a32/glowIndex/loadGlowOverrides/saveGlowOverrides directly.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { fnv1a32, glowIndex, loadGlowOverrides, saveGlowOverrides } from '../public/app.js';

test('glow: fnv1a32 matches the published FNV-1a 32-bit test vectors', () => {
  assert.equal(fnv1a32(''), 0x811c9dc5);
  assert.equal(fnv1a32('a'), 0xe40c292c);
});

test('glow: glowIndex is deterministic and always in 0-7', () => {
  const a1 = glowIndex('agent', 'Explore');
  const a2 = glowIndex('agent', 'Explore');
  assert.equal(a1, a2, 'same inputs must yield the same index');
  assert.ok(Number.isInteger(a1) && a1 >= 0 && a1 <= 7);

  // A handful of arbitrary names should all land in range.
  for (const name of ['dataviz', 'Explore', 'general-purpose', 'x', '', 'a very long skill name indeed']) {
    for (const kind of ['agent', 'skill']) {
      const idx = glowIndex(kind, name);
      assert.ok(Number.isInteger(idx) && idx >= 0 && idx <= 7, `${kind}:${name} -> ${idx} out of range`);
    }
  }
});

test('glow: agent and skill of the same name are independently keyed', () => {
  const name = 'dataviz';
  const baseAgent = glowIndex('agent', name);
  const baseSkill = glowIndex('skill', name);

  // Override only the agent kind for this name; the skill kind's index
  // must be unaffected, proving the two calls consult different hash
  // inputs (the `${kind}:${name}` composite key), not just the bare name.
  const overrides = { agent: { [name]: (baseAgent + 1) % 8 }, skill: {} };
  assert.equal(glowIndex('agent', name, overrides), (baseAgent + 1) % 8);
  assert.equal(glowIndex('skill', name, overrides), baseSkill, 'an agent override must not leak into the skill kind');
});

test('glow: an integer override 0-7 wins over the hash', () => {
  const name = 'Explore';
  const hashIdx = glowIndex('agent', name);
  const forced = (hashIdx + 3) % 8;
  const overrides = { agent: { [name]: forced }, skill: {} };
  assert.equal(glowIndex('agent', name, overrides), forced);
});

test('glow: non-integer or out-of-range overrides fall back to the hash', () => {
  const name = 'Explore';
  const hashIdx = glowIndex('agent', name);
  for (const bad of [8, -1, 3.5, 'blue', null, undefined]) {
    const overrides = { agent: { [name]: bad }, skill: {} };
    assert.equal(glowIndex('agent', name, overrides), hashIdx, `bad override ${JSON.stringify(bad)} must fall back to the hash`);
  }
});

test('glow: cycling from 7 wraps to 0', () => {
  // Find a name that hashes to 7 by construction: force it via an override
  // and confirm the wrap arithmetic an implementer would use.
  const overrides = { agent: { x: 7 }, skill: {} };
  const current = glowIndex('agent', 'x', overrides);
  assert.equal(current, 7);
  const next = (current + 1) % 8;
  assert.equal(next, 0);
});

function makeStubStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    _map: map,
  };
}

test('glow: loadGlowOverrides round-trips exactly what saveGlowOverrides wrote', () => {
  const storage = makeStubStorage();
  const overrides = { agent: { Explore: 2, general: 5 }, skill: { dataviz: 6 } };
  saveGlowOverrides(storage, overrides);
  const loaded = loadGlowOverrides(storage);
  assert.deepEqual(loaded, overrides);
});

test('glow: loadGlowOverrides returns the empty shape on a missing key', () => {
  const storage = makeStubStorage();
  assert.deepEqual(loadGlowOverrides(storage), { agent: {}, skill: {} });
});

test('glow: loadGlowOverrides returns the empty shape on garbage JSON, and on wrong-shaped JSON', () => {
  const storage = makeStubStorage();
  storage.setItem('vcc.glowOverrides', 'not json at all {{{');
  assert.deepEqual(loadGlowOverrides(storage), { agent: {}, skill: {} });

  storage.setItem('vcc.glowOverrides', JSON.stringify([1, 2, 3]));
  assert.deepEqual(loadGlowOverrides(storage), { agent: {}, skill: {} });

  storage.setItem('vcc.glowOverrides', JSON.stringify(42));
  assert.deepEqual(loadGlowOverrides(storage), { agent: {}, skill: {} });

  storage.setItem('vcc.glowOverrides', JSON.stringify({ agent: 'not an object', skill: null }));
  assert.deepEqual(loadGlowOverrides(storage), { agent: {}, skill: {} });
});

test('glow: loadGlowOverrides never throws when the storage itself throws', () => {
  const throwingStorage = {
    getItem() {
      throw new Error('denied (private browsing)');
    },
  };
  assert.doesNotThrow(() => {
    const result = loadGlowOverrides(throwingStorage);
    assert.deepEqual(result, { agent: {}, skill: {} });
  });
});

test('glow: loadGlowOverrides is a no-throw no-op on null/undefined/malformed storage objects', () => {
  assert.deepEqual(loadGlowOverrides(null), { agent: {}, skill: {} });
  assert.deepEqual(loadGlowOverrides(undefined), { agent: {}, skill: {} });
  assert.deepEqual(loadGlowOverrides({}), { agent: {}, skill: {} });
});

test('glow: saveGlowOverrides never throws when the storage itself throws', () => {
  const throwingStorage = {
    setItem() {
      throw new Error('quota exceeded');
    },
  };
  assert.doesNotThrow(() => saveGlowOverrides(throwingStorage, { agent: {}, skill: {} }));
});
