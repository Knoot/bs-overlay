import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const source = await readFile(new URL('../src/app/services/data-puller-socket.service.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, experimentalDecorators: true }
});

const embeddedCover = 'data:image/png;base64,AAA=';
const remoteCover = 'https://cdn.beatsaver.com/cover.jpg';
const map = (hash = 'ABC', cover = null) => ({
  InLevel: true, Hash: hash, Difficulty: 'Expert', MapType: 'Standard', CoverImage: cover, Duration: 120
});

function createHarness() {
  const sockets = [];
  const events = [];
  const timers = new Map();
  let timerId = 0;

  class FakeWebSocket {
    static OPEN = 1;
    readyState = 0;

    constructor(url) {
      this.url = url;
      sockets.push(this);
    }

    open() {
      this.readyState = 1;
      this.onopen?.({});
    }

    receive(payload) {
      this.onmessage?.({ data: JSON.stringify(payload) });
    }

    close() {
      this.readyState = 3;
      this.onclose?.({});
    }
  }

  const exports = {};
  vm.runInNewContext(outputText, {
    exports,
    require: (name) => {
      assert.equal(name, '@angular/core');
      return { Injectable: () => (target) => target };
    },
    WebSocket: FakeWebSocket,
    window: {
      setTimeout: (callback, delay) => {
        timers.set(++timerId, { callback, delay });
        return timerId;
      },
      clearTimeout: (id) => timers.delete(id)
    }
  });

  const service = new exports.DataPullerSocketService();
  service.connect({
    onOpen: () => {},
    onMessage: (payload) => events.push(structuredClone(payload)),
    onDisconnect: () => events.push({ _event: 'disconnected' })
  });
  const [mapSocket, liveSocket] = sockets;
  mapSocket.open();
  liveSocket.open();

  function runTimer(expectedDelay) {
    const entry = [...timers].find(([, timer]) => timer.delay === expectedDelay);
    assert.ok(entry, `Expected a timer of ${expectedDelay} ms`);
    const [id, { callback }] = entry;
    timers.delete(id);
    callback();
  }

  return { service, sockets, events, timers, mapSocket, liveSocket, runTimer };
}

test('late cover updates change only the cover, preserve a local image and ignore an empty update', () => {
  const { service, events, timers, mapSocket, liveSocket } = createHarness();
  mapSocket.receive(map());
  liveSocket.receive({ TimeElapsed: 20, Score: 100 });
  mapSocket.receive(map('ABC', remoteCover));
  mapSocket.receive(map('ABC', embeddedCover));
  mapSocket.receive(map('ABC', remoteCover));
  mapSocket.receive(map());

  assert.equal(events.filter((event) => event._event === 'mapInfo').length, 1);
  assert.deepEqual(events.filter((event) => event._event === 'mapCover'), [
    { _event: 'mapCover', mapCoverChanged: remoteCover },
    { _event: 'mapCover', mapCoverChanged: embeddedCover }
  ]);
  assert.equal(events.find((event) => event._event === 'score').scoreEvent.time, 20);
  assert.equal(timers.size, 0);
  service.destroy();
});

test('a one-shot MapData connection can recover an image stored but not broadcast by DataPuller', () => {
  const { service, sockets, events, timers, mapSocket, runTimer } = createHarness();
  mapSocket.receive(map());
  runTimer(1000);
  const snapshot = sockets[2];
  assert.match(snapshot.url, /\/MapData$/);
  snapshot.open();
  snapshot.receive(map('ABC', embeddedCover));

  assert.equal(snapshot.readyState, 3);
  assert.deepEqual(events.at(-1), { _event: 'mapCover', mapCoverChanged: embeddedCover });
  assert.equal(timers.size, 0);
  assert.equal(mapSocket.readyState, 1);
  service.destroy();
});

test('missing images have a bounded recovery and snapshots never reset the game connection', () => {
  const { service, sockets, events, timers, mapSocket, runTimer } = createHarness();
  mapSocket.receive(map());
  runTimer(1000);
  sockets[2].receive(map());
  runTimer(3000);
  runTimer(2000);

  assert.equal(sockets.length, 4);
  assert.equal(timers.size, 0);
  assert.equal(events.filter((event) => event._event === 'disconnected').length, 0);
  assert.equal(mapSocket.readyState, 1);
  service.destroy();
});

test('a snapshot for the previous map cannot replace a cover after a map change', () => {
  const { service, sockets, events, timers, mapSocket, runTimer } = createHarness();
  mapSocket.receive(map());
  runTimer(1000);
  const snapshot = sockets[2];
  const lateMessage = snapshot.onmessage;
  mapSocket.receive(map('DEF', remoteCover));
  lateMessage({ data: JSON.stringify(map('ABC', embeddedCover)) });

  assert.equal(snapshot.readyState, 3);
  assert.equal(events.at(-1).mapInfoChanged.coverRaw, remoteCover);
  assert.equal(timers.size, 0);
  service.destroy();
});

test('LiveData reconnection restores the latest map and recovered cover', () => {
  const { service, sockets, events, mapSocket, liveSocket, runTimer } = createHarness();
  mapSocket.receive(map());
  mapSocket.receive(map('ABC', embeddedCover));
  mapSocket.receive(map());
  liveSocket.close();
  runTimer(1000);
  sockets[2].open();

  assert.equal(events.filter((event) => event._event === 'disconnected').length, 1);
  assert.equal(events.filter((event) => event._event === 'mapInfo').length, 2);
  assert.equal(events.at(-1).mapInfoChanged.coverRaw, embeddedCover);
  service.destroy();
});

test('a malformed MapData packet reconnects and restores the same map instead of suppressing it', () => {
  const { service, sockets, events, mapSocket, runTimer } = createHarness();
  mapSocket.receive(map('ABC', embeddedCover));
  mapSocket.onmessage({ data: 'invalid JSON' });
  runTimer(1000);
  sockets[2].open();
  sockets[2].receive(map('ABC', embeddedCover));

  assert.equal(mapSocket.readyState, 3);
  assert.equal(events.filter((event) => event._event === 'disconnected').length, 1);
  assert.equal(events.filter((event) => event._event === 'mapInfo').length, 2);
  assert.equal(events.at(-1).mapInfoChanged.coverRaw, embeddedCover);
  service.destroy();
});
