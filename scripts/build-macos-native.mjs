import { chmod, copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

if (process.platform !== 'darwin') {
  throw new Error('The native macOS application must be packaged on macOS.');
}

const root = resolve('.');
const release = resolve('release');
const appBundle = join(release, 'WebGlow.app');
const resources = join(appBundle, 'Contents', 'Resources');
const appDirectory = join(resources, 'app');
const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
const nodeVersion = process.env.WEBGLOW_NODE_VERSION || '22.18.0';
const cacheDirectory = join(tmpdir(), 'webglow-native-runtime-cache');
const architectures = [
  { name: 'x64', swiftTarget: 'x86_64' },
  { name: 'arm64', swiftTarget: 'arm64' },
];

function run(command, args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { cwd: root, stdio: 'inherit', ...options });
    child.once('error', rejectPromise);
    child.once('exit', (code, signal) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`${command} exited with ${signal ?? code ?? 'an unknown status'}.`));
    });
  });
}

function capture(command, args) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.once('error', rejectPromise);
    child.once('exit', (code) => code === 0 ? resolvePromise(output.trim()) : rejectPromise(new Error(`${command} failed with ${code}.`)));
  });
}

async function download(url, destination) {
  await run('curl', ['--fail', '--location', '--silent', '--show-error', '--retry', '3', '--connect-timeout', '20', '--output', destination, url]);
}

async function downloadNodeRuntime(architecture, runtimeDirectory, temporaryDirectory) {
  const cacheRuntime = join(cacheDirectory, `node-v${nodeVersion}-darwin-${architecture}`);
  const cacheBinary = join(cacheRuntime, 'bin/node');
  if (!(await stat(cacheBinary).catch(() => undefined))) {
    const archive = join(cacheDirectory, `node-v${nodeVersion}-darwin-${architecture}.tar.gz`);
    await mkdir(cacheRuntime, { recursive: true });
    await download(`https://nodejs.org/dist/v${nodeVersion}/node-v${nodeVersion}-darwin-${architecture}.tar.gz`, archive);
    await run('tar', ['-xzf', archive, '-C', cacheRuntime, '--strip-components=1']);
  }
  const nodeBinary = join(runtimeDirectory, `node-${architecture}`);
  await copyFile(cacheBinary, nodeBinary);
  await chmod(nodeBinary, 0o755);
}

async function downloadCloudflared(architecture, binaryArchitecture, binaryDirectory, temporaryDirectory) {
  const cacheBinary = join(cacheDirectory, `cloudflared-${architecture}`);
  if (!(await stat(cacheBinary).catch(() => undefined))) {
    const archive = join(cacheDirectory, `cloudflared-${architecture}.tgz`);
    const extracted = join(cacheDirectory, `cloudflared-${architecture}`);
    await mkdir(extracted, { recursive: true });
    await download(`https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-${binaryArchitecture}.tgz`, archive);
    await run('tar', ['-xzf', archive, '-C', extracted]);
    const binary = (await readdir(extracted)).find((name) => name === 'cloudflared' || name === 'cloudflared-darwin');
    if (!binary) throw new Error(`Could not find cloudflared in the ${architecture} release archive.`);
    await copyFile(join(extracted, binary), cacheBinary);
    await chmod(cacheBinary, 0o755);
  }
  const destination = join(binaryDirectory, `cloudflared-${architecture}`);
  await copyFile(cacheBinary, destination);
  await chmod(destination, 0o755);
}

async function prepareUsbBindings(temporaryDirectory) {
  const usbPackage = JSON.parse(await readFile(join(appDirectory, 'node_modules/usb/package.json'), 'utf8'));
  const bindings = [
    { packageName: '@node-usb/usb-darwin-x64', binary: 'usb.darwin-x64.node' },
    { packageName: '@node-usb/usb-darwin-arm64', binary: 'usb.darwin-arm64.node' },
  ];
  for (const binding of bindings) {
    const version = usbPackage.optionalDependencies?.[binding.packageName];
    if (!version) throw new Error(`${binding.packageName} is not declared by usb.`);
    const packageDirectory = join(appDirectory, 'node_modules/@node-usb', binding.packageName.slice('@node-usb/'.length));
    const binaryPath = join(packageDirectory, binding.binary);
    try {
      await readFile(binaryPath);
      continue;
    } catch {
      // npm ci includes only the host architecture; add the other prebuilt N-API binding below.
    }
    await mkdir(packageDirectory, { recursive: true });
    const packDirectory = join(temporaryDirectory, binding.packageName.replaceAll('/', '-'));
    await mkdir(packDirectory, { recursive: true });
    await run('npm', ['pack', `${binding.packageName}@${version}`, '--pack-destination', packDirectory]);
    const archive = (await readdir(packDirectory)).find((name) => name.endsWith('.tgz'));
    if (!archive) throw new Error(`npm pack did not produce ${binding.packageName}.`);
    await run('tar', ['-xzf', join(packDirectory, archive), '-C', packageDirectory, '--strip-components=1']);
    await readFile(binaryPath);
  }
}

function xml(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function infoPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleDisplayName</key><string>WebGlow</string>
  <key>CFBundleExecutable</key><string>WebGlow</string>
  <key>CFBundleIdentifier</key><string>com.webglow.console</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>WebGlow</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${xml(version)}</string>
  <key>CFBundleVersion</key><string>${xml(version.split('.').map((part) => part.replace(/\D.*$/, '') || '0').join('.'))}</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.utilities</string>
  <key>LSMinimumSystemVersion</key><string>12.3</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSLocalNetworkUsageDescription</key><string>WebGlow connects to guest display devices, WLED fixtures, and Art-Net lighting fixtures on your local network.</string>
  <key>NSMicrophoneUsageDescription</key><string>WebGlow listens to the selected microphone to decode SMPTE LTC timecode for cue playback.</string>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>NSPrincipalClass</key><string>NSApplication</string>
</dict></plist>
`;
}

await mkdir(cacheDirectory, { recursive: true });
if (process.env.WEBGLOW_REFRESH_MAC_RUNTIME === '1') await rm(cacheDirectory, { recursive: true, force: true });
await mkdir(cacheDirectory, { recursive: true });
if (process.env.WEBGLOW_REFRESH_MAC_RUNTIME !== '1') {
  for (const architecture of ['x64', 'arm64']) {
    const cachedNode = join(cacheDirectory, `node-v${nodeVersion}-darwin-${architecture}`, 'bin/node');
    const bundledNode = join(appBundle, 'Contents/Resources/runtime', `node-${architecture}`);
    if (!(await stat(cachedNode).catch(() => undefined)) && await stat(bundledNode).catch(() => undefined)) {
      await mkdir(join(cacheDirectory, `node-v${nodeVersion}-darwin-${architecture}`, 'bin'), { recursive: true });
      await copyFile(bundledNode, cachedNode);
    }
    const cachedCloudflared = join(cacheDirectory, `cloudflared-${architecture}`);
    const bundledCloudflared = join(appBundle, 'Contents/Resources/bin', `cloudflared-${architecture}`);
    if (!(await stat(cachedCloudflared).catch(() => undefined)) && await stat(bundledCloudflared).catch(() => undefined)) {
      await copyFile(bundledCloudflared, cachedCloudflared);
    }
  }
}
await rm(release, { recursive: true, force: true });
await mkdir(join(appBundle, 'Contents/MacOS'), { recursive: true });
await mkdir(appDirectory, { recursive: true });
await mkdir(join(resources, 'runtime'), { recursive: true });
await mkdir(join(resources, 'bin'), { recursive: true });
await mkdir(join(release, '.native-work'), { recursive: true });
const temporaryDirectory = join(release, '.native-work');
try {
  await copyFile(join(root, 'package.json'), join(appDirectory, 'package.json'));
  await copyFile(join(root, 'package-lock.json'), join(appDirectory, 'package-lock.json'));
  await run('npm', ['ci', '--omit=dev', '--prefix', appDirectory]);
  await run('ditto', [join(root, 'dist'), join(appDirectory, 'dist')]);
  await prepareUsbBindings(temporaryDirectory);

  const runtimeDirectory = join(resources, 'runtime');
  const binaryDirectory = join(resources, 'bin');
  await Promise.all([
    downloadNodeRuntime('x64', runtimeDirectory, temporaryDirectory),
    downloadNodeRuntime('arm64', runtimeDirectory, temporaryDirectory),
    downloadCloudflared('x64', 'amd64', binaryDirectory, temporaryDirectory),
    downloadCloudflared('arm64', 'arm64', binaryDirectory, temporaryDirectory),
  ]);

  const sdk = await capture('xcrun', ['--sdk', 'macosx', '--show-sdk-path']);
  const nativeBinaryDirectory = join(temporaryDirectory, 'native');
  await mkdir(nativeBinaryDirectory, { recursive: true });
  const nativeBinaries = [];
  for (const architecture of architectures) {
    const binary = join(nativeBinaryDirectory, `WebGlow-${architecture.name}`);
    await run('swiftc', [
      '-O', '-parse-as-library', '-swift-version', '5', '-target', `${architecture.swiftTarget}-apple-macosx12.0`, '-sdk', sdk,
      join(root, 'native-macos/WebGlowApp.swift'),
      '-framework', 'SwiftUI', '-framework', 'AppKit', '-framework', 'WebKit', '-framework', 'AVFoundation',
      '-o', binary,
    ]);
    nativeBinaries.push(binary);
  }
  await run('lipo', ['-create', ...nativeBinaries, '-output', join(appBundle, 'Contents/MacOS/WebGlow')]);
  await chmod(join(appBundle, 'Contents/MacOS/WebGlow'), 0o755);
  await writeFile(join(appBundle, 'Contents/Info.plist'), infoPlist());
  await run('codesign', ['--force', '--deep', '--sign', '-', appBundle]);
  await run('codesign', ['--verify', '--deep', '--strict', appBundle]);

  const staging = join(temporaryDirectory, 'dmg');
  await mkdir(staging, { recursive: true });
  await run('ditto', [appBundle, join(staging, 'WebGlow.app')]);
  await run('ln', ['-s', '/Applications', join(staging, 'Applications')]);
  const dmgPath = join(release, `WebGlow-${version}-macOS-universal.dmg`);
  await run('hdiutil', ['create', '-volname', 'WebGlow', '-srcfolder', staging, '-ov', '-format', 'UDZO', dmgPath]);
  console.log(`Built ${dmgPath}`);

  if (process.argv.includes('--open')) await run('open', [appBundle]);
} finally {
  await rm(temporaryDirectory, { recursive: true, force: true });
}
