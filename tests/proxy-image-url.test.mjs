import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const source = await readFile(new URL('../src/app/directives/proxy-image-url.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
});
const { getImageProxyUrls } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);

const prefix = 'http://127.0.0.1:29470/BSOverlayProxy/v1/proxy?url=';
const image = 'https://cdn.beatsaver.com/image.png?a=1&b=2';

test('keeps configured proxy order and uses the image route for BSOverlayProxy', () => {
  const custom = 'https://corsproxy.io/?';
  const customWithUrl = 'https://example.net/image?url=';
  const urls = getImageProxyUrls(image, `${custom}, ${prefix}, ${customWithUrl}, ${custom}`, true);
  assert.deepEqual(urls, [
    custom + encodeURIComponent(image),
    'http://127.0.0.1:29470/BSOverlayProxy/v1/image?url=' + encodeURIComponent(image),
    customWithUrl + encodeURIComponent(image)
  ]);
  assert.equal(new URL(urls[1]).searchParams.get('url'), image);
});

test('requires explicit opt-in even when BSOverlayProxy is configured', () => {
  assert.deepEqual(getImageProxyUrls(image, prefix), []);
  assert.deepEqual(getImageProxyUrls(image, prefix, false), []);
  assert.equal(getImageProxyUrls(image, prefix, true).length, 1);
});

test('skips malformed, credentialed and non-HTTP proxy prefixes', () => {
  for (const candidate of [
    '', 'https://[invalid]/proxy?url=', 'javascript:alert(',
    'http://127.0.0.1:29470@evil.example/BSOverlayProxy/v1/proxy?url='
  ]) {
    assert.deepEqual(getImageProxyUrls(image, candidate, true), []);
  }
});

test('does not rewrite a custom proxy that merely resembles a loopback host', () => {
  const custom = 'http://127.0.0.1.evil.example:29470/BSOverlayProxy/v1/proxy?url=';
  assert.deepEqual(getImageProxyUrls(image, custom, true), [custom + encodeURIComponent(image)]);
});

test('leaves embedded cover data and non-HTTPS images alone', () => {
  for (const original of ['', 'data:image/png;base64,AAA=', 'http://example.com/image.png']) {
    assert.deepEqual(getImageProxyUrls(original, prefix, true), []);
  }
});

test('respects the configured BSOverlayProxy mode and preserves explicit image opt-in', async () => {
  async function loadModule(relative, dependencies = {}) {
    const code = await readFile(new URL(relative, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, experimentalDecorators: true }
    });
    const exports = {};
    vm.runInNewContext(outputText, { exports, ...dependencies });
    return exports;
  }

  const constants = await loadModule('../src/app/constants/overlay.constants.ts');
  const custom = 'https://example.net/image?url=';
  const storage = new Map([[constants.STORAGE_KEY, JSON.stringify({
    useLocalApiProxy: true, localApiProxyPort: 32123, customProxy: custom
  })]]);
  const window = {
    location: { search: '', pathname: '/index.html', hash: '' },
    history: { replaceState: (_state, _title, url) => { window.location.search = new URL(url, 'http://localhost').search; } }
  };
  const { OverlayConfigService } = await loadModule('../src/app/services/overlay-config.service.ts', {
    URLSearchParams,
    window,
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key)
    },
    require: (name) => name === '@angular/core' ? { Injectable: () => (target) => target } : constants
  });

  const configService = new OverlayConfigService();
  const oldConfig = configService.loadConfig();
  assert.equal(oldConfig.proxyImages, false);
  assert.deepEqual(getImageProxyUrls(image, configService.getApiProxyPrefixes(oldConfig), oldConfig.proxyImages), []);

  window.location.search = '?proxyImages=true';
  const enabledConfig = configService.loadConfig();
  assert.equal(enabledConfig.proxyImages, true);
  assert.deepEqual(getImageProxyUrls(image, configService.getApiProxyPrefixes(enabledConfig), true), [
    'http://127.0.0.1:32123/BSOverlayProxy/v1/image?url=' + encodeURIComponent(image)
  ]);
  assert.deepEqual(getImageProxyUrls(image, configService.getApiProxyPrefixes({ ...enabledConfig, useLocalApiProxy: false }), true), [
    custom + encodeURIComponent(image)
  ]);

  configService.setConfig(enabledConfig);
  configService.persistConfig();
  configService.syncQueryParams(enabledConfig);
  assert.equal(JSON.parse(storage.get(constants.STORAGE_KEY)).proxyImages, true);
  assert.equal(new URLSearchParams(window.location.search).get('proxyImages'), 'true');
});
