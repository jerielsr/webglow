import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { buildApp } from '../dist/app.js';
import { WledClient } from '../dist/wled-client.js';

async function withApp(callback, configuration = {}, services = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'webglow-test-'));
  const app = await buildApp({
    logger: false,
    config: {
      dataFile: join(directory, 'lights.json'),
      staticRoot: resolve('dist/public'),
      ...configuration,
    },
    ...services,
  });
  await app.ready();

  try {
    return await callback(app, directory);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
}

function waitForWebSocketOpen(socket) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('WebSocket did not open in time.')), 2_000);
    socket.addEventListener(
      'open',
      () => {
        clearTimeout(timeout);
        resolve();
      },
      { once: true },
    );
    socket.addEventListener(
      'error',
      () => {
        clearTimeout(timeout);
        reject(new Error('WebSocket failed to open.'));
      },
      { once: true },
    );
  });
}

function waitForWebSocketMessage(socket) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('WebSocket message did not arrive in time.')), 2_000);
    socket.addEventListener(
      'message',
      (event) => {
        clearTimeout(timeout);
        resolve(JSON.parse(String(event.data)));
      },
      { once: true },
    );
    socket.addEventListener(
      'error',
      () => {
        clearTimeout(timeout);
        reject(new Error('WebSocket failed while waiting for a message.'));
      },
      { once: true },
    );
  });
}

test('creates a light and updates its rendered state', async () => {
  await withApp(async (app) => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/lights',
      payload: { id: 'phone-1', name: 'Kitchen phone' },
    });

    assert.equal(created.statusCode, 201);
    assert.deepEqual(created.json().light.state, {
      on: false,
      brightness: 100,
      color: '#FFFFFF',
      pattern: 'solid',
      speed: 50,
      fadeMs: 0,
      phaseOffset: 0,
      patternStartedAt: created.json().light.state.patternStartedAt,
    });
    assert.equal(created.json().displayPath, '/display/phone-1');

    const updated = await app.inject({
      method: 'PATCH',
      url: '/api/v1/lights/phone-1',
      payload: {
        name: 'Renamed kitchen phone',
        on: true,
        brightness: 42.5,
        color: '#0aB',
        pattern: 'pulse',
        speed: 25,
        fadeMs: 1250,
        phaseOffset: 0.25,
        expectedRevision: 0,
      },
    });

    assert.equal(updated.statusCode, 200);
    assert.equal(updated.json().name, 'Renamed kitchen phone');
    assert.deepEqual(updated.json().state, {
      on: true,
      brightness: 42.5,
      color: '#00AABB',
      pattern: 'pulse',
      speed: 25,
      fadeMs: 1250,
      phaseOffset: 0.25,
      patternStartedAt: updated.json().state.patternStartedAt,
    });
    assert.equal(updated.json().revision, 1);

    const listed = await app.inject({ method: 'GET', url: '/api/v1/lights' });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.json().lights.length, 1);
    assert.equal(listed.json().lights[0].name, 'Renamed kitchen phone');
  });
});

test('programmer visual layers validate and persist above media', async () => {
  await withApp(async (app) => {
    await app.inject({ method: 'POST', url: '/api/v1/lights', payload: { id: 'layered-display', name: 'Layered display' } });
    const layers = [
      { id: 'snow-1', pattern: 'snowflakes', color: '#EAF8FF', opacity: 72, density: 36, size: 52, speed: 40 },
      { id: 'orbit-1', pattern: 'orbit', color: '#FF8AC7', opacity: 48, density: 18, size: 76, speed: 64 },
    ];
    const updated = await app.inject({
      method: 'PATCH',
      url: '/api/v1/lights/layered-display',
      payload: {
        on: true,
        color: '#1833AA',
        pattern: 'breathe',
        mediaUrl: '/media/00000000-0000-4000-8000-000000000001.gif',
        mediaKind: 'image',
        mediaOpacity: 55,
        layers,
      },
    });
    assert.equal(updated.statusCode, 200);
    assert.equal(updated.json().state.pattern, 'breathe');
    assert.equal(updated.json().state.mediaOpacity, 55);
    assert.equal(updated.json().state.mediaUrl, '/media/00000000-0000-4000-8000-000000000001.gif');
    assert.deepEqual(updated.json().state.layers, layers);

    const invalid = await app.inject({
      method: 'PATCH',
      url: '/api/v1/lights/layered-display',
      payload: { layers: [{ id: 'bad', pattern: 'laser', color: '#ffffff', opacity: 100, density: 12, size: 48, speed: 35 }] },
    });
    assert.equal(invalid.statusCode, 400);
  });
});

test('fixture numbers can change without changing stable fixture IDs', async () => {
  await withApp(async (app) => {
    const first = await app.inject({ method: 'POST', url: '/api/v1/lights', payload: { id: 'fixture-a' } });
    const second = await app.inject({ method: 'POST', url: '/api/v1/lights', payload: { id: 'fixture-b' } });
    assert.equal(first.json().light.fixtureNumber, 1);
    assert.equal(second.json().light.fixtureNumber, 2);

    const changed = await app.inject({ method: 'PATCH', url: '/api/v1/lights/fixture-a', payload: { fixtureNumber: 17 } });
    assert.equal(changed.statusCode, 200);
    assert.equal(changed.json().id, 'fixture-a');
    assert.equal(changed.json().fixtureNumber, 17);

    const conflict = await app.inject({ method: 'PATCH', url: '/api/v1/lights/fixture-a', payload: { fixtureNumber: 2 } });
    assert.equal(conflict.statusCode, 409);
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/lights/fixture-a' })).json().id, 'fixture-a');
  });
});

test('serves the public join page and requires lights to be created before they can be fetched', async () => {
  await withApp(async (app) => {
    const portal = await app.inject({ method: 'GET', url: '/' });
    assert.equal(portal.statusCode, 200);
    assert.match(portal.headers['content-type'], /^text\/html/);
    assert.match(portal.body, /Join the room/);

    const setup = await app.inject({ method: 'GET', url: '/setup' });
    assert.equal(setup.statusCode, 308);
    assert.equal(setup.headers.location, '/admin/setup');
    const setupPage = await app.inject({ method: 'GET', url: setup.headers.location });
    assert.equal(setupPage.statusCode, 200);
    assert.match(setupPage.body, /WebGlow Console/);

    const monitor = await app.inject({ method: 'GET', url: '/monitor' });
    assert.equal(monitor.statusCode, 308);
    assert.equal(monitor.headers.location, '/admin/monitor');
    const monitorPage = await app.inject({ method: 'GET', url: monitor.headers.location });
    assert.equal(monitorPage.statusCode, 200);
    assert.match(monitorPage.body, /Live service health/);

    const playback = await app.inject({ method: 'GET', url: '/playback' });
    assert.equal(playback.statusCode, 308);
    assert.equal(playback.headers.location, '/admin/playback');
    const playbackPage = await app.inject({ method: 'GET', url: playback.headers.location });
    assert.equal(playbackPage.statusCode, 200);
    assert.match(playbackPage.body, /id="view-playback"/);
    const timelinesAlias = await app.inject({ method: 'GET', url: '/timelines' });
    assert.equal(timelinesAlias.statusCode, 308);
    assert.equal(timelinesAlias.headers.location, '/admin/timelines');

    const join = await app.inject({ method: 'GET', url: '/join' });
    assert.equal(join.statusCode, 308);
    assert.equal(join.headers.location, '/');

    const settings = await app.inject({ method: 'GET', url: '/settings' });
    assert.equal(settings.statusCode, 308);
    assert.equal(settings.headers.location, '/admin/settings');

    const missing = await app.inject({ method: 'GET', url: '/api/v1/lights/tablet' });
    assert.equal(missing.statusCode, 404);

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/lights',
      payload: { id: 'tablet', name: 'Living room tablet' },
    });
    assert.equal(created.statusCode, 201);

    const state = await app.inject({ method: 'GET', url: '/api/v1/lights/tablet' });
    assert.equal(state.statusCode, 200);
    assert.equal(state.json().id, 'tablet');
    assert.equal(state.json().state.on, false);

    const page = await app.inject({ method: 'GET', url: '/display/tablet' });
    assert.equal(page.statusCode, 200);
    assert.match(page.headers['content-type'], /^text\/html/);
    assert.match(page.body, /Your WebGlow light/);
    assert.match(page.body, /Created by Jeriel/);
    assert.match(page.body, /Psalm 18:28 \(NIV\)/);
  });
});

test('rejects invalid updates and stale revisions', async () => {
  await withApp(async (app) => {
    await app.inject({ method: 'POST', url: '/api/v1/lights', payload: { id: 'desk' } });

    const invalid = await app.inject({
      method: 'PATCH',
      url: '/api/v1/lights/desk',
      payload: { brightness: 101 },
    });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().error.code, 'invalid_request');

    const stale = await app.inject({
      method: 'PATCH',
      url: '/api/v1/lights/desk',
      payload: { on: true, expectedRevision: 1 },
    });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, 'revision_conflict');
  });
});

test('protects control routes when WEBGLOW_API_TOKEN is configured', async () => {
  await withApp(
    async (app) => {
      const unauthenticated = await app.inject({
        method: 'POST',
        url: '/api/v1/lights',
        payload: { id: 'protected' },
      });
      assert.equal(unauthenticated.statusCode, 401);
      assert.equal(unauthenticated.headers['www-authenticate'], 'Bearer');

      const authenticated = await app.inject({
        method: 'POST',
        url: '/api/v1/lights',
        headers: { authorization: 'Bearer secret-token' },
        payload: { id: 'protected' },
      });
      assert.equal(authenticated.statusCode, 201);

      const deleteWithoutToken = await app.inject({
        method: 'DELETE',
        url: '/api/v1/lights/protected',
      });
      assert.equal(deleteWithoutToken.statusCode, 401);
    },
    { apiToken: 'secret-token' },
  );
});

test('manages API bearer tokens only through an authenticated portal session', async () => {
  await withApp(
    async (app) => {
      const hiddenFromBearerClients = await app.inject({
        method: 'GET',
        url: '/api/v1/settings/api-token',
        headers: { authorization: 'Bearer environment-token' },
      });
      assert.equal(hiddenFromBearerClients.statusCode, 401);
      const generateWithoutSession = await app.inject({
        method: 'POST',
        url: '/api/v1/settings/api-token/generate',
        headers: { authorization: 'Bearer environment-token' },
        payload: {},
      });
      assert.equal(generateWithoutSession.statusCode, 401);

      const account = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup',
        payload: { username: 'token-admin', password: 'a-long-test-password' },
      });
      const cookieHeader = Array.isArray(account.headers['set-cookie'])
        ? account.headers['set-cookie'][0]
        : account.headers['set-cookie'];
      const sessionCookie = cookieHeader.split(';')[0];

      const current = await app.inject({
        method: 'GET',
        url: '/api/v1/settings/api-token',
        headers: { cookie: sessionCookie },
      });
      assert.equal(current.statusCode, 200);
      assert.equal(current.headers['cache-control'], 'no-store');
      assert.equal(current.json().token, 'environment-token');
      assert.equal(current.json().source, 'environment');

      const ordinarySettings = await app.inject({
        method: 'GET',
        url: '/api/v1/settings',
        headers: { cookie: sessionCookie },
      });
      assert.doesNotMatch(JSON.stringify(ordinarySettings.json()), /environment-token/);

      const savedToken = 'saved-' + 'A'.repeat(58);
      const updated = await app.inject({
        method: 'PUT',
        url: '/api/v1/settings/api-token',
        headers: { cookie: sessionCookie },
        payload: { token: savedToken },
      });
      assert.equal(updated.statusCode, 200);
      assert.doesNotMatch(JSON.stringify(updated.json()), new RegExp(savedToken));
      const settingsAfterUpdate = await app.inject({
        method: 'GET',
        url: '/api/v1/settings',
        headers: { cookie: sessionCookie },
      });
      assert.doesNotMatch(JSON.stringify(settingsAfterUpdate.json()), new RegExp(savedToken));

      const oldTokenAccess = await app.inject({
        method: 'GET',
        url: '/api/v1/lights',
        headers: { authorization: 'Bearer environment-token' },
      });
      assert.equal(oldTokenAccess.statusCode, 401);
      const newTokenAccess = await app.inject({
        method: 'GET',
        url: '/api/v1/lights',
        headers: { authorization: `Bearer ${savedToken}` },
      });
      assert.equal(newTokenAccess.statusCode, 200);

      const generated = await app.inject({
        method: 'POST',
        url: '/api/v1/settings/api-token/generate',
        headers: { cookie: sessionCookie },
        payload: {},
      });
      assert.equal(generated.statusCode, 200);
      assert.match(generated.json().token, /^[a-f0-9]{64}$/);
      assert.equal(generated.headers['cache-control'], 'no-store');

      const cleared = await app.inject({
        method: 'DELETE',
        url: '/api/v1/settings/api-token',
        headers: { cookie: sessionCookie },
      });
      assert.equal(cleared.statusCode, 200);
      assert.equal(cleared.json().source, 'environment');
      const fallbackAccess = await app.inject({
        method: 'GET',
        url: '/api/v1/lights',
        headers: { authorization: 'Bearer environment-token' },
      });
      assert.equal(fallbackAccess.statusCode, 200);
    },
    { apiToken: 'environment-token' },
  );
});

test('uses a portal session for protected management and persists display settings', async () => {
  await withApp(
    async (app, directory) => {
      const beforeSetup = await app.inject({ method: 'GET', url: '/api/v1/auth/status' });
      assert.equal(beforeSetup.json().setupRequired, true);

      const account = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup',
        payload: { username: 'portal-admin', password: 'a-long-test-password' },
      });
      assert.equal(account.statusCode, 201);
      const cookieHeader = Array.isArray(account.headers['set-cookie'])
        ? account.headers['set-cookie'][0]
        : account.headers['set-cookie'];
      assert.ok(cookieHeader);
      const sessionCookie = cookieHeader.split(';')[0];

      const unauthenticated = await app.inject({ method: 'GET', url: '/api/v1/lights' });
      assert.equal(unauthenticated.statusCode, 401);

      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/lights',
        headers: { cookie: sessionCookie },
        payload: { id: 'portal-light' },
      });
      assert.equal(created.statusCode, 201);

      const settings = await app.inject({
        method: 'PATCH',
        url: '/api/v1/settings',
        headers: { cookie: sessionCookie },
        payload: { publicBaseUrl: 'https://lights.example.test/webglow/' },
      });
      assert.equal(settings.statusCode, 200);
      assert.equal(settings.json().publicBaseUrl, 'https://lights.example.test/webglow');

      const serverSettings = await app.inject({
        method: 'GET',
        url: '/api/v1/settings',
        headers: { cookie: sessionCookie },
      });
      assert.equal(serverSettings.statusCode, 200);
      assert.equal(serverSettings.json().server.port, 1828);

      const tunnelSettings = await app.inject({
        method: 'PATCH',
        url: '/api/v1/tunnel',
        headers: { cookie: sessionCookie },
        payload: { token: 'test-cloudflare-connector-token-secret', hostname: 'lights.example.test', autoStart: true },
      });
      assert.equal(tunnelSettings.statusCode, 200);
      assert.equal(tunnelSettings.json().configured, true);
      assert.equal(tunnelSettings.json().hostname, 'lights.example.test');
      assert.equal(tunnelSettings.json().autoStart, true);
      assert.equal(JSON.stringify(tunnelSettings.json()).includes('test-cloudflare-connector-token-secret'), false);
      assert.equal((await stat(join(directory, 'settings.json'))).mode & 0o777, 0o600);

      const tunnelStatus = await app.inject({ method: 'GET', url: '/api/v1/tunnel', headers: { cookie: sessionCookie } });
      assert.equal(tunnelStatus.statusCode, 200);
      assert.equal(tunnelStatus.json().configured, true);
      assert.equal(JSON.stringify(tunnelStatus.json()).includes('test-cloudflare-connector-token-secret'), false);

      const invalidTunnelHostname = await app.inject({
        method: 'PATCH',
        url: '/api/v1/tunnel',
        headers: { cookie: sessionCookie },
        payload: { hostname: 'https://lights.example.test' },
      });
      assert.equal(invalidTunnelHostname.statusCode, 400);

      const metrics = await app.inject({
        method: 'GET',
        url: '/api/v1/metrics',
        headers: { cookie: sessionCookie },
      });
      assert.equal(metrics.statusCode, 200);
      assert.equal(typeof metrics.json().process.rssBytes, 'number');
    },
    { apiToken: 'automation-token', passwordResetToken: 'recovery-token' },
  );
});

test('registers guest display lights and exposes the share QR and resource summary', async () => {
  await withApp(async (app) => {
    const closed = await app.inject({
      method: 'POST',
      url: '/api/v1/guest-registration',
      payload: { name: 'Guest One' },
    });
    assert.equal(closed.statusCode, 403);

    const settings = await app.inject({
      method: 'PATCH',
      url: '/api/v1/settings',
      payload: { guestRegistrationEnabled: true },
    });
    assert.equal(settings.statusCode, 200);
    assert.equal(settings.json().guestRegistrationEnabled, true);

    const status = await app.inject({ method: 'GET', url: '/api/v1/guest-registration' });
    assert.deepEqual(status.json(), { enabled: true, seatSections: ['Left', 'Centre', 'Right'] });

    const registered = await app.inject({
      method: 'POST',
      url: '/api/v1/guest-registration',
      payload: { name: 'Guest One', keepAwake: true },
    });
    assert.equal(registered.statusCode, 201);
    assert.match(registered.json().light.id, /^guest-/);
    assert.equal(registered.json().light.name, 'Guest One');
    assert.equal(registered.json().light.guest.displayName, 'Guest One');
    assert.equal(registered.json().light.guest.keepAwake, true);
    assert.equal(registered.json().displayPath, '/display/' + registered.json().light.id);

    const qr = await app.inject({ method: 'GET', url: '/api/v1/guest-registration/qr' });
    assert.equal(qr.statusCode, 200);
    assert.match(qr.headers['content-type'], /^image\/svg\+xml/);
    assert.match(qr.body, /<svg/);

    const applicationQr = await app.inject({ method: 'GET', url: '/api/v1/application-url/qr' });
    assert.equal(applicationQr.statusCode, 200);
    assert.match(applicationQr.headers['content-type'], /^image\/svg\+xml/);
    assert.match(applicationQr.body, /<svg/);

    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    assert.ok(address && typeof address !== 'string');
    const socket = new WebSocket(
      `ws://127.0.0.1:${address.port}/api/v1/ws?role=display&lightId=${registered.json().light.id}`,
    );
    const snapshotPromise = waitForWebSocketMessage(socket);
    await waitForWebSocketOpen(socket);
    assert.equal((await snapshotPromise).type, 'state.snapshot');

    const summary = await app.inject({ method: 'GET', url: '/api/v1/guests' });
    assert.equal(summary.statusCode, 200);
    assert.equal(summary.json().registered, 1);
    assert.equal(summary.json().active, 1);
    assert.equal(summary.json().activeSockets, 1);
    assert.equal(summary.json().guests[0].name, 'Guest One');
    assert.ok(summary.json().resources.persistedStateBytes > 0);
    assert.ok(summary.json().resources.outboundWebsocketBytes > 0);
    const socketClosed = new Promise((resolve) => socket.addEventListener('close', resolve, { once: true }));
    socket.close();
    await socketClosed;
  });
});

test('updates groups and creates phased chases', async () => {
  await withApp(async (app) => {
    await app.inject({ method: 'POST', url: '/api/v1/lights', payload: { id: 'left' } });
    await app.inject({ method: 'POST', url: '/api/v1/lights', payload: { id: 'right' } });

    const batch = await app.inject({
      method: 'POST',
      url: '/api/v1/lights/batch',
      payload: {
        ids: 'all',
        state: { on: true, color: '#1ac', brightness: 68, pattern: 'twinkle', speed: 32, fadeMs: 500 },
        direction: 'reverse',
      },
    });
    assert.equal(batch.statusCode, 200);
    assert.equal(batch.json().count, 2);
    assert.equal(batch.json().lights[0].state.color, '#11AACC');
    assert.equal(batch.json().lights[1].state.fadeMs, 500);
    assert.deepEqual(Object.fromEntries(batch.json().lights.map((light) => [light.id, light.state.phaseOffset])), {
      right: 0,
      left: 0.5,
    });

    for (const pattern of ['breathe', 'pulse', 'strobe', 'rainbow', 'ramp-up', 'ramp-down', 'multi-chase']) {
      const effect = await app.inject({
        method: 'POST',
        url: '/api/v1/lights/batch',
        payload: { ids: 'all', state: { pattern, speed: 48, ...(pattern === 'multi-chase' ? { colors: ['#ff0000', '#00ff00', '#0000ff'], colorTransition: 'ramp', colorTransitions: ['ramp-up', 'snap', 'ramp-down'], colorStepMs: 1250 } : {}) }, direction: 'reverse' },
      });
      assert.equal(effect.statusCode, 200);
      assert.deepEqual(Object.fromEntries(effect.json().lights.map((light) => [light.id, light.state.phaseOffset])), {
        right: 0,
        left: 0.5,
      });
      if (pattern === 'multi-chase') {
        assert.deepEqual(effect.json().lights[0].state.colors, ['#FF0000', '#00FF00', '#0000FF']);
        assert.equal(effect.json().lights[0].state.colorTransition, 'ramp-up');
        assert.deepEqual(effect.json().lights[0].state.colorTransitions, ['ramp-up', 'snap', 'ramp-down']);
        assert.equal(effect.json().lights[0].state.colorStepMs, 1250);
      }
    }

    const invalidChaseSteps = await app.inject({
      method: 'POST',
      url: '/api/v1/lights/batch',
      payload: { ids: 'all', state: { pattern: 'multi-chase', colors: ['#ff0000', '#00ff00', '#0000ff'], colorTransitions: ['snap', 'ramp-up'] } },
    });
    assert.equal(invalidChaseSteps.statusCode, 400);

    const chase = await app.inject({
      method: 'POST',
      url: '/api/v1/lights/chase',
      payload: { ids: ['left', 'right'], speed: 62, fadeMs: 1000, color: '#f80' },
    });
    assert.equal(chase.statusCode, 200);
    assert.equal(chase.json().count, 2);
    assert.deepEqual(
      chase.json().lights.map((light) => light.state.phaseOffset),
      [0, 0.5],
    );
    assert.ok(chase.json().lights.every((light) => light.state.pattern === 'chase' && light.state.on));
  });
});

test('directional effects follow the operator-defined guest section order', async () => {
  await withApp(async (app) => {
    await app.inject({ method: 'PATCH', url: '/api/v1/settings', payload: { guestRegistrationEnabled: true, seatSections: ['Balcony', 'Center', 'Floor'] } });
    for (const section of ['Floor', 'Balcony', 'Center']) {
      const registered = await app.inject({ method: 'POST', url: '/api/v1/guest-registration', payload: { name: section, section } });
      assert.equal(registered.statusCode, 201);
    }
    const forward = await app.inject({ method: 'POST', url: '/api/v1/lights/batch', payload: { ids: 'all', state: { on: true, pattern: 'chase', speed: 45 }, direction: 'front-to-back' } });
    assert.equal(forward.statusCode, 200);
    assert.deepEqual(forward.json().lights.map((light) => light.guest.section), ['Balcony', 'Center', 'Floor']);
    const reverse = await app.inject({ method: 'POST', url: '/api/v1/lights/batch', payload: { ids: 'all', state: { pattern: 'chase', speed: 45 }, direction: 'back-to-front' } });
    assert.equal(reverse.statusCode, 200);
    assert.deepEqual(reverse.json().lights.map((light) => light.guest.section), ['Floor', 'Center', 'Balcony']);
  });
});

test('virtual subsections distribute each guest section into finer effect groups', async () => {
  await withApp(async (app) => {
    const settings = await app.inject({ method: 'PATCH', url: '/api/v1/settings', payload: {
      guestRegistrationEnabled: true,
      seatSections: ['Center'],
      virtualSubsectionsEnabled: true,
      virtualSubsectionsCount: 3,
    } });
    assert.equal(settings.statusCode, 200);
    assert.equal(settings.json().virtualSubsectionsEnabled, true);
    assert.equal(settings.json().virtualSubsectionsCount, 3);
    for (const name of ['Guest 1', 'Guest 2', 'Guest 3', 'Guest 4', 'Guest 5', 'Guest 6']) {
      const registered = await app.inject({ method: 'POST', url: '/api/v1/guest-registration', payload: { name, section: 'Center' } });
      assert.equal(registered.statusCode, 201);
    }
    const output = await app.inject({ method: 'POST', url: '/api/v1/lights/batch', payload: { ids: 'all', state: { pattern: 'chase', speed: 45 }, direction: 'forward' } });
    assert.equal(output.statusCode, 200);
    assert.deepEqual(output.json().lights.map((light) => light.guest.displayName), ['Guest 1', 'Guest 4', 'Guest 2', 'Guest 5', 'Guest 3', 'Guest 6']);
  });
});

test('adds and drives a WLED fixture through its JSON API', async () => {
  const calls = [];
  const wledClient = new WledClient(async (url, init) => {
    calls.push({ url, init });
    const body = init?.method === 'POST'
      ? { state: { on: true } }
      : {
          info: { name: 'Garden pixels' },
          effects: ['Solid', 'Breathe', 'Strobe', 'Rainbow', 'Chase', 'Twinkle'],
          state: {
            on: true,
            bri: 128,
            transition: 5,
            seg: [{ id: 0, bri: 128, col: [[12, 34, 56]], fx: 0, sx: 64 }],
          },
        };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  });

  await withApp(async (app) => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/lights',
      payload: { id: 'garden-wled', kind: 'wled', wled: { url: 'http://wled.test', segment: 0 } },
    });
    assert.equal(created.statusCode, 201);
    assert.equal(created.json().light.kind, 'wled');
    assert.equal(created.json().light.name, 'Garden pixels');
    assert.equal(created.json().light.state.color, '#0C2238');
    assert.equal(created.json().displayPath, undefined);

    const display = await app.inject({ method: 'GET', url: '/display/garden-wled' });
    assert.equal(display.statusCode, 409);

    const updated = await app.inject({
      method: 'PATCH',
      url: '/api/v1/lights/garden-wled',
      payload: { on: true, brightness: 75, color: '#f0a', pattern: 'breathe', speed: 40, fadeMs: 1000 },
    });
    assert.equal(updated.statusCode, 200);
    const command = JSON.parse(calls.at(-1).init.body);
    assert.equal(command.on, true);
    assert.equal(command.tt, 10);
    assert.deepEqual(command.seg[0].col, [[255, 0, 170], [0, 0, 0], [0, 0, 0]]);
    assert.equal(command.seg[0].fx, 1);
    assert.equal(command.seg[0].sx, 102);
    assert.equal(command.tb, updated.json().state.patternStartedAt >>> 0);

    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/lights',
      payload: { id: 'stage-wled', kind: 'wled', wled: { url: 'http://second-wled.test', segment: 0 } },
    });
    assert.equal(second.statusCode, 201);
    const batch = await app.inject({
      method: 'POST',
      url: '/api/v1/lights/batch',
      payload: { ids: ['garden-wled', 'stage-wled'], state: { on: true, pattern: 'chase', speed: 55 } },
    });
    assert.equal(batch.statusCode, 200);
    const synchronizedCommands = calls.filter((call) => call.init?.method === 'POST').slice(-2).map((call) => JSON.parse(call.init.body));
    assert.equal(synchronizedCommands[0].tb, synchronizedCommands[1].tb);
    assert.equal(synchronizedCommands[0].tb, batch.json().lights[0].state.patternStartedAt >>> 0);
    assert.equal(batch.json().lights[0].state.patternStartedAt, batch.json().lights[1].state.patternStartedAt);

    const refreshed = await app.inject({ method: 'POST', url: '/api/v1/lights/garden-wled/wled/refresh' });
    assert.equal(refreshed.statusCode, 200);
    assert.equal(refreshed.json().light.kind, 'wled');
  }, {}, { wledClient });
});

test('explains macOS Local Network permission when a WLED host is unreachable', { skip: process.platform !== 'darwin' }, async () => {
  const wledClient = new WledClient(async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('No route to host'), { code: 'EHOSTUNREACH' }) });
  });

  await withApp(async (app) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/lights',
      payload: { id: 'wled-network-failure', kind: 'wled', wled: { url: 'http://wled.test', segment: 0 } },
    });
    assert.equal(response.statusCode, 502);
    assert.match(response.body, /Local Network/);
    assert.match(response.body, /unsigned or duplicate app copies/);
  }, {}, { wledClient });
});

test('records, plays, and deletes persistent console cues', async () => {
  await withApp(async (app) => {
    await app.inject({ method: 'POST', url: '/api/v1/lights', payload: { id: 'cue-left' } });
    await app.inject({ method: 'POST', url: '/api/v1/lights', payload: { id: 'cue-right' } });

    const record = await app.inject({
      method: 'POST',
      url: '/api/v1/scenes',
      payload: {
        id: '1.5',
        name: 'Ocean look',
        ids: ['cue-left', 'cue-right'],
        state: { on: true, brightness: 71, color: '#07c', pattern: 'breathe', speed: 34, fadeMs: 2000 },
      },
    });
    assert.equal(record.statusCode, 201);
    assert.equal(record.json().scene.name, 'Ocean look');

    const fadeUpdate = await app.inject({
      method: 'PATCH',
      url: '/api/v1/scenes/1.5',
      payload: { state: { fadeMs: 1500 } },
    });
    assert.equal(fadeUpdate.statusCode, 200);
    assert.equal(fadeUpdate.json().scene.state.fadeMs, 1500);

    const listed = await app.inject({ method: 'GET', url: '/api/v1/scenes' });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.json().scenes.length, 1);

    const go = await app.inject({ method: 'POST', url: '/api/v1/scenes/1.5/go' });
    assert.equal(go.statusCode, 200);
    assert.equal(go.json().count, 2);
    assert.ok(go.json().lights.every((light) => light.state.fadeMs === 1500));
    assert.ok(go.json().lights.every((light) => light.state.color === '#0077CC' && light.state.pattern === 'breathe'));

    const duplicate = await app.inject({
      method: 'POST',
      url: '/api/v1/scenes',
      payload: { id: '1.5', ids: 'all', state: { on: false } },
    });
    assert.equal(duplicate.statusCode, 409);

    const deleted = await app.inject({ method: 'DELETE', url: '/api/v1/scenes/1.5' });
    assert.equal(deleted.statusCode, 204);
    const gone = await app.inject({ method: 'POST', url: '/api/v1/scenes/1.5/go' });
    assert.equal(gone.statusCode, 404);
  });
});

test('merges cue attributes into selected fixtures without replacing the shared look or other fixtures', async () => {
  const wledClient = new WledClient(async (_url, init) => {
    const body = init?.method === 'POST'
      ? { state: { on: true } }
      : {
          info: { name: 'Merge-test WLED' },
          effects: ['Solid', 'Breathe', 'Strobe', 'Rainbow', 'Chase', 'Twinkle'],
          state: { on: true, bri: 128, transition: 0, seg: [{ id: 0, bri: 128, col: [[18, 34, 68]], fx: 0, sx: 64 }] },
        };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  });

  await withApp(async (app) => {
    for (const id of ['merge-left', 'merge-right']) {
      const created = await app.inject({ method: 'POST', url: '/api/v1/lights', payload: { id } });
      assert.equal(created.statusCode, 201);
    }
    const artnet = await app.inject({
      method: 'POST',
      url: '/api/v1/lights',
      payload: { id: 'merge-artnet', kind: 'artnet', artnet: { address: '127.0.0.1', universe: 7, profileId: 'stairville-led-par-64-5ch', startAddress: 1 } },
    });
    assert.equal(artnet.statusCode, 201);
    const wled = await app.inject({
      method: 'POST',
      url: '/api/v1/lights',
      payload: { id: 'merge-wled', kind: 'wled', wled: { url: 'http://wled.test', segment: 0 } },
    });
    assert.equal(wled.statusCode, 201);

    const sharedLook = { on: true, brightness: 72, color: '#124477', pattern: 'breathe', speed: 32, fadeMs: 0 };
    const createdCue = await app.inject({
      method: 'POST',
      url: '/api/v1/scenes',
      payload: { id: 'merge-check', ids: ['merge-left', 'merge-right'], state: sharedLook },
    });
    assert.equal(createdCue.statusCode, 201);

    const firstMerge = await app.inject({
      method: 'PATCH',
      url: '/api/v1/scenes/merge-check',
      payload: {
        stateMode: 'merge',
        ids: ['merge-left', 'merge-right', 'merge-artnet', 'merge-wled'],
        fixtureStates: {
          'merge-artnet': { brightness: 41, color: '#D03564', pattern: 'pulse', speed: 81 },
          'merge-wled': { brightness: 49, color: '#3355CC', pattern: 'rainbow', speed: 63 },
        },
      },
    });
    assert.equal(firstMerge.statusCode, 200);
    assert.deepEqual(firstMerge.json().scene.state, sharedLook);
    assert.deepEqual(firstMerge.json().scene.fixtureStates['merge-artnet'], {
      brightness: 41, color: '#D03564', pattern: 'pulse', speed: 81,
    });
    assert.deepEqual(firstMerge.json().scene.fixtureStates['merge-wled'], {
      brightness: 49, color: '#3355CC', pattern: 'rainbow', speed: 63,
    });

    const secondMerge = await app.inject({
      method: 'PATCH',
      url: '/api/v1/scenes/merge-check',
      payload: { stateMode: 'merge', fixtureStates: { 'merge-artnet': { speed: 88 }, 'merge-wled': { speed: 77 } } },
    });
    assert.equal(secondMerge.statusCode, 200);
    assert.deepEqual(secondMerge.json().scene.fixtureStates['merge-artnet'], {
      brightness: 41, color: '#D03564', pattern: 'pulse', speed: 88,
    });
    assert.equal(secondMerge.json().scene.fixtureStates['merge-wled'].speed, 77);

    const exported = await app.inject({ method: 'GET', url: '/api/v1/showfile' });
    assert.equal(exported.statusCode, 200);
    const showfile = exported.json();
    assert.deepEqual(showfile.cues.find((cue) => cue.id === 'merge-check').fixtureStates['merge-artnet'], {
      brightness: 41, color: '#D03564', pattern: 'pulse', speed: 88,
    });
    assert.equal(showfile.cues.find((cue) => cue.id === 'merge-check').fixtureStates['merge-wled'].speed, 77);
    const imported = await app.inject({ method: 'PUT', url: '/api/v1/showfile', payload: showfile });
    assert.equal(imported.statusCode, 200);
    const reloaded = await app.inject({ method: 'GET', url: '/api/v1/scenes' });
    assert.deepEqual(reloaded.json().scenes.find((cue) => cue.id === 'merge-check').fixtureStates['merge-artnet'], {
      brightness: 41, color: '#D03564', pattern: 'pulse', speed: 88,
    });
    assert.equal(reloaded.json().scenes.find((cue) => cue.id === 'merge-check').fixtureStates['merge-wled'].speed, 77);

    const go = await app.inject({ method: 'POST', url: '/api/v1/scenes/merge-check/go' });
    assert.equal(go.statusCode, 200);
    const outputs = new Map(go.json().lights.map((light) => [light.id, light.state]));
    assert.equal(outputs.get('merge-left').color, '#124477');
    assert.equal(outputs.get('merge-left').brightness, 72);
    assert.equal(outputs.get('merge-left').pattern, 'breathe');
    assert.equal(outputs.get('merge-right').color, '#124477');
    assert.equal(outputs.get('merge-artnet').color, '#D03564');
    assert.equal(outputs.get('merge-artnet').brightness, 41);
    assert.equal(outputs.get('merge-artnet').pattern, 'pulse');
    assert.equal(outputs.get('merge-artnet').speed, 88);
    assert.equal(outputs.get('merge-wled').color, '#3355CC');
    assert.equal(outputs.get('merge-wled').pattern, 'rainbow');
    assert.equal(outputs.get('merge-wled').speed, 77);

    const sharedMerge = await app.inject({
      method: 'PATCH',
      url: '/api/v1/scenes/merge-check',
      payload: { stateMode: 'merge', state: { color: '#0A7' } },
    });
    assert.equal(sharedMerge.statusCode, 200);
    assert.equal(sharedMerge.json().scene.state.color, '#00AA77');
    assert.equal(sharedMerge.json().scene.fixtureStates['merge-artnet'].color, undefined);
    assert.equal(sharedMerge.json().scene.fixtureStates['merge-artnet'].speed, 88);

    const sharedGo = await app.inject({ method: 'POST', url: '/api/v1/scenes/merge-check/go' });
    const sharedOutputs = new Map(sharedGo.json().lights.map((light) => [light.id, light.state]));
    assert.equal(sharedOutputs.get('merge-left').color, '#00AA77');
    assert.equal(sharedOutputs.get('merge-artnet').color, '#00AA77');
    assert.equal(sharedOutputs.get('merge-artnet').speed, 88);

    const overwrite = await app.inject({
      method: 'PATCH',
      url: '/api/v1/scenes/merge-check',
      payload: { stateMode: 'replace', ids: ['merge-artnet'], state: { on: true, color: '#335577' } },
    });
    assert.equal(overwrite.statusCode, 200);
    assert.equal(overwrite.json().scene.fixtureStates, undefined);
    assert.deepEqual(overwrite.json().scene.state, { on: true, color: '#335577' });
  }, {}, { wledClient });
});

test('triggers and deletes cues with nonnumeric IDs', async () => {
  await withApp(async (app) => {
    await app.inject({ method: 'POST', url: '/api/v1/lights', payload: { id: 'string-cue-target' } });
    const cueId = 'cue-3f1b9c84-2f61-4a70-a955-15a2c8e8bb7d';
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/scenes',
      payload: { id: cueId, name: 'Imported cue', ids: ['string-cue-target'], state: { on: true, color: '#168BFF' } },
    });
    assert.equal(created.statusCode, 201);
    assert.equal(created.json().scene.id, cueId);

    const trigger = await app.inject({ method: 'POST', url: `/api/v1/scenes/${encodeURIComponent(cueId)}/go` });
    assert.equal(trigger.statusCode, 200);
    assert.equal(trigger.json().scene.id, cueId);

    const deleted = await app.inject({ method: 'DELETE', url: `/api/v1/scenes/${encodeURIComponent(cueId)}` });
    assert.equal(deleted.statusCode, 204);
    const gone = await app.inject({ method: 'POST', url: `/api/v1/scenes/${encodeURIComponent(cueId)}/go` });
    assert.equal(gone.statusCode, 404);
  });
});

test('FreeShow cue trigger keys are portal-managed and scoped to one cue', async () => {
  await withApp(async (app) => {
    const account = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: { username: 'freeshow-admin', password: 'a-long-test-password' },
    });
    const cookieHeader = Array.isArray(account.headers['set-cookie'])
      ? account.headers['set-cookie'][0]
      : account.headers['set-cookie'];
    const sessionCookie = cookieHeader.split(';')[0];

    await app.inject({ method: 'POST', url: '/api/v1/lights', headers: { cookie: sessionCookie }, payload: { id: 'freeshow-target' } });
    for (const id of ['6', '7']) {
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/scenes',
        headers: { cookie: sessionCookie },
        payload: { id, name: 'Cue ' + id, ids: ['freeshow-target'], state: { on: true, color: '#168BFF' } },
      });
      assert.equal(created.statusCode, 201);
    }

    const withoutKey = await app.inject({ method: 'POST', url: '/api/v1/scenes/6/go' });
    assert.equal(withoutKey.statusCode, 401);
    const keyResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/scenes/6/trigger-token',
      headers: { cookie: sessionCookie },
      payload: {},
    });
    assert.equal(keyResponse.statusCode, 200);
    assert.equal(keyResponse.headers['cache-control'], 'no-store');
    assert.match(keyResponse.json().token, /^[a-f0-9]{64}$/);

    const scenes = await app.inject({ method: 'GET', url: '/api/v1/scenes', headers: { cookie: sessionCookie } });
    assert.doesNotMatch(JSON.stringify(scenes.json()), new RegExp(keyResponse.json().token));
    const wrongCue = await app.inject({
      method: 'POST',
      url: '/api/v1/scenes/7/go',
      payload: { triggerToken: keyResponse.json().token },
    });
    assert.equal(wrongCue.statusCode, 401);
    const triggered = await app.inject({
      method: 'POST',
      url: '/api/v1/scenes/6/go',
      payload: { triggerToken: keyResponse.json().token },
    });
    assert.equal(triggered.statusCode, 200);

    const revoked = await app.inject({
      method: 'DELETE',
      url: '/api/v1/scenes/6/trigger-token',
      headers: { cookie: sessionCookie },
    });
    assert.equal(revoked.statusCode, 204);
    const rejectedAfterRevoke = await app.inject({
      method: 'POST',
      url: '/api/v1/scenes/6/go',
      payload: { triggerToken: keyResponse.json().token },
    });
    assert.equal(rejectedAfterRevoke.statusCode, 401);
  });
});

test('resets portal access using the configured recovery token', async () => {
  await withApp(
    async (app) => {
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/setup',
        payload: { username: 'reset-user', password: 'an-initial-password' },
      });
      assert.equal(created.statusCode, 201);

      const badReset = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/reset-password',
        payload: { username: 'reset-user', resetToken: 'wrong', newPassword: 'a-new-safe-password' },
      });
      assert.equal(badReset.statusCode, 401);

      const reset = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/reset-password',
        payload: { username: 'reset-user', resetToken: 'recovery-token', newPassword: 'a-new-safe-password' },
      });
      assert.equal(reset.statusCode, 204);

      const login = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { username: 'reset-user', password: 'a-new-safe-password' },
      });
      assert.equal(login.statusCode, 200);
    },
    { passwordResetToken: 'recovery-token' },
  );
});

test('configures a recovery key in Settings and uses it for forgot-password reset', async () => {
  await withApp(async (app) => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: { username: 'recovery-user', password: 'an-initial-password' },
    });
    const cookieHeader = Array.isArray(created.headers['set-cookie'])
      ? created.headers['set-cookie'][0]
      : created.headers['set-cookie'];
    const sessionCookie = cookieHeader.split(';')[0];

    const before = await app.inject({ method: 'GET', url: '/api/v1/auth/status' });
    assert.equal(before.json().passwordResetConfigured, false);
    const unauthorized = await app.inject({ method: 'GET', url: '/api/v1/settings/recovery-token' });
    assert.equal(unauthorized.statusCode, 401);

    const recoveryKey = 'recovery-' + 'K'.repeat(56);
    const saved = await app.inject({
      method: 'PUT',
      url: '/api/v1/settings/recovery-token',
      headers: { cookie: sessionCookie },
      payload: { token: recoveryKey },
    });
    assert.equal(saved.statusCode, 200);
    assert.equal(saved.json().configured, true);

    const configured = await app.inject({ method: 'GET', url: '/api/v1/auth/status' });
    assert.equal(configured.json().passwordResetConfigured, true);
    const revealed = await app.inject({
      method: 'GET',
      url: '/api/v1/settings/recovery-token',
      headers: { cookie: sessionCookie },
    });
    assert.equal(revealed.json().token, recoveryKey);
    const ordinarySettings = await app.inject({
      method: 'GET',
      url: '/api/v1/settings',
      headers: { cookie: sessionCookie },
    });
    assert.doesNotMatch(JSON.stringify(ordinarySettings.json()), new RegExp(recoveryKey));

    const reset = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: { username: 'recovery-user', resetToken: recoveryKey, newPassword: 'a-new-safe-password' },
    });
    assert.equal(reset.statusCode, 204);

    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'recovery-user', password: 'a-new-safe-password' },
    });
    assert.equal(login.statusCode, 200);
  });
});

test('broadcasts a snapshot and later state changes to a display websocket', async () => {
  await withApp(async (app) => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/lights',
      payload: { id: 'websocket-display' },
    });
    assert.equal(created.statusCode, 201);

    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    assert.ok(address && typeof address !== 'string');

    const socket = new WebSocket(
      `ws://127.0.0.1:${address.port}/api/v1/ws?role=display&lightId=websocket-display`,
    );
    const snapshotPromise = waitForWebSocketMessage(socket);
    await waitForWebSocketOpen(socket);

    const snapshot = await snapshotPromise;
    assert.equal(snapshot.type, 'state.snapshot');
    assert.equal(snapshot.light.id, 'websocket-display');
    assert.equal(snapshot.light.state.on, false);

    const changedPromise = waitForWebSocketMessage(socket);
    const update = await app.inject({
      method: 'PATCH',
      url: '/api/v1/lights/websocket-display',
      payload: { on: true, color: '#f0a', pattern: 'rainbow' },
    });
    assert.equal(update.statusCode, 200);

    const changed = await changedPromise;
    assert.equal(changed.type, 'state.changed');
    assert.equal(changed.light.state.on, true);
    assert.equal(changed.light.state.color, '#FF00AA');
    assert.equal(changed.light.state.pattern, 'rainbow');

    const deletedPromise = waitForWebSocketMessage(socket);
    const deletedResponse = await app.inject({
      method: 'DELETE',
      url: '/api/v1/lights/websocket-display',
    });
    assert.equal(deletedResponse.statusCode, 204);
    const deleted = await deletedPromise;
    assert.deepEqual(deleted, { type: 'light.deleted', lightId: 'websocket-display' });

    const missing = await app.inject({ method: 'GET', url: '/api/v1/lights/websocket-display' });
    assert.equal(missing.statusCode, 404);
    socket.close();
  });
});
