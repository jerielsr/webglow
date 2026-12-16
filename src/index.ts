import { buildApp } from './app.js';
import { getConfig } from './config.js';
import { prepareHttpsListener } from './https.js';
import { refreshStaleListenerHost } from './network-address.js';
import { readSavedNetworkListenerSettings, SettingsStore } from './settings-store.js';

const configured = getConfig();
const savedNetwork = await readSavedNetworkListenerSettings(configured.settingsFile);
const config = {
  ...configured,
  ...(!process.env.HOST?.trim() && savedNetwork.host ? { host: refreshStaleListenerHost(savedNetwork.host) } : {}),
  ...(!process.env.PORT && savedNetwork.port ? { port: savedNetwork.port } : {}),
  ...(!process.env.WEBGLOW_HTTPS_PORT && savedNetwork.httpsPort ? { httpsPort: savedNetwork.httpsPort } : {}),
  ...(!process.env.WEBGLOW_HTTPS_PUBLIC_PORT && !process.env.WEBGLOW_HTTPS_HOST_PORT && savedNetwork.httpsPort
    ? { httpsPublicPort: savedNetwork.httpsPort }
    : {}),
};
const settingsStore = new SettingsStore(configured.settingsFile);
await settingsStore.initialize();
if (!process.env.HOST?.trim() && savedNetwork.host && config.host !== savedNetwork.host) {
  await settingsStore.updatePublicSettings({ networkHost: config.host });
  console.warn(`Saved listener address ${savedNetwork.host} is not assigned on this network; listening on all interfaces instead.`);
}
if (config.httpsEnabled && config.port === config.httpsPort) {
  throw new Error('The saved HTTPS port must differ from the saved HTTP port.');
}
const app = await buildApp({ config, settingsStore });

let shuttingDown = false;
const closeServer = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  await app.close().catch((error) => app.log.error(error, 'Error while shutting down WebGlow.'));
};
process.once('SIGINT', () => { void closeServer(); });
process.once('SIGTERM', () => { void closeServer(); });

try {
  const secureListener = await prepareHttpsListener(app, config);
  await app.listen({ host: config.host, port: config.port });
  await secureListener.start();
} catch (error) {
  app.log.error(error);
  process.exitCode = 1;
  await app.close().catch((closeError) => app.log.error(closeError));
}
