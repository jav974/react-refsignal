// Checks the built package, which the Jest suite can't: it runs against src/.
// The entry points must share one copy of the core, in ESM and in CJS.
// Usage: npm run build && npm run check:dist
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dist = path.resolve(process.argv[2] ?? 'dist');
const require = createRequire(import.meta.url);
const ENTRIES = ['index', 'persist', 'broadcast', 'devtools'];

const loaders = {
  esm: (entry) => import(pathToFileURL(path.join(dist, `${entry}.mjs`)).href),
  cjs: (entry) => require(path.join(dist, `${entry}.js`)),
};

function memoryStorage() {
  const writes = [];
  return {
    writes,
    get: () => Promise.resolve(null),
    set: (_key, value) => (writes.push(value), Promise.resolve()),
    remove: () => Promise.resolve(),
  };
}

function memoryTransport() {
  const posts = [];
  return { posts, post: (msg) => posts.push(msg), listen: () => () => {} };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const exportsOf = {};

for (const [format, load] of Object.entries(loaders)) {
  const [core, persistEntry, broadcastEntry, devtoolsEntry] = await Promise.all(
    ENTRIES.map(load),
  );
  const { createRefSignal, batch } = core;
  exportsOf[format] = [core, persistEntry, broadcastEntry, devtoolsEntry].map(
    (entry) =>
      Object.keys(entry)
        .filter((key) => key !== 'default' && key !== 'module.exports')
        .sort(),
  );

  // Signal-level options are activated by importing the subpath
  const storage = memoryStorage();
  const persisted = createRefSignal(0, { persist: { key: 'a', storage } });
  await settle();
  storage.writes.length = 0;
  persisted.update(1);
  assert.equal(storage.writes.length, 1, `${format}: persist option is inert`);

  const transport = memoryTransport();
  const shared = createRefSignal(0, { broadcast: { channel: 'a', transport } });
  await settle();
  transport.posts.length = 0;
  shared.update(1);
  assert.equal(
    transport.posts.length,
    1,
    `${format}: broadcast option is inert`,
  );

  // Store-level: one write and one message per batch
  const storeStorage = memoryStorage();
  const storeTransport = memoryTransport();
  const factory = () => ({ a: createRefSignal(0), b: createRefSignal(0) });
  const persistedStore = persistEntry.persist(factory, {
    key: 'b',
    storage: storeStorage,
  })();
  const sharedStore = broadcastEntry.broadcast(factory, {
    channel: 'b',
    transport: storeTransport,
  })();
  await settle();
  for (const [name, store, log] of [
    ['persist', persistedStore, storeStorage.writes],
    ['broadcast', sharedStore, storeTransport.posts],
  ]) {
    log.length = 0;
    batch(() => {
      store.a.update(1);
      store.b.update(1);
    });
    assert.equal(
      log.length,
      1,
      `${format}: ${name} fires per signal, not per batch`,
    );
  }
}

assert.deepEqual(exportsOf.cjs, exportsOf.esm, 'CJS and ESM exports differ');
console.log('dist OK: ESM and CJS entry points share one core');
process.exit(0); // broadcast heartbeats would keep the process alive
