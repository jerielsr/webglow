import { buildApp } from './app.js';
import { getConfig } from './config.js';
import { prepareHttpsListener } from './https.js';
import { readSavedNetworkListenerSettings } from './settings-store.js';

const configured = getConfig();
const savedNetwork = await readSavedNetworkListenerSettings(configured.settingsFile);
const config = {
  ...configured,
  ...(!process.env.HOST?.trim() && savedNetwork.host ? { host: savedNetwork.host } : {}),
  ...(!process.env.PORT && savedNetwork.port ? { port: savedNetwork.port } : {}),
  ...(!process.env.WEBGLOW_HTTPS_PORT && savedNetwork.httpsPort ? { httpsPort: savedNetwork.httpsPort } : {}),
  ...(!process.env.WEBGLOW_HTTPS_PUBLIC_PORT && !process.env.WEBGLOW_HTTPS_HOST_PORT && savedNetwork.httpsPort
    ? { httpsPublicPort: savedNetwork.httpsPort }
    : {}),
};
if (config.httpsEnabled && config.port === config.httpsPort) {
  throw new Error('The saved HTTPS port must differ from the saved HTTP port.');
}
const app = await buildApp({ config });

try {
  const secureListener = await prepareHttpsListener(app, config);
  await app.listen({ host: config.host, port: config.port });
  await secureListener.start();
} catch (error) {
  app.log.error(error);
  process.exitCode = 1;
  await app.close().catch((closeError) => app.log.error(closeError));
}
