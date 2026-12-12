import { createSocket, type Socket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { isIPv4 } from 'node:net';

import { ApiError } from './errors.js';
import { buildArtNetUniverse } from './dmx.js';
import type { DmxFixtureProfile, LightResource } from './types.js';

export const ARTNET_UDP_PORT = 6454;
export const ARTNET_AUTO_INTERFACE = 'auto';
const ARTNET_FRAME_INTERVAL_MS = 40;

export interface ArtNetNetworkInterface {
  name: string;
  address: string;
  broadcastAddress?: string;
  label: string;
}

interface ArtNetTarget {
  key: string;
  address: string;
  universe: number;
}

interface ArtNetFadeTransition {
  from: { on: boolean; brightness: number; color: string };
  startedAt: number;
  durationMs: number;
}

function ipv4Number(address: string): number {
  return address.split('.').reduce((value, octet) => ((value << 8) | Number(octet)) >>> 0, 0);
}

function ipv4String(value: number): string {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 0xff).join('.');
}

function directedBroadcastAddress(address: string, netmask: string | undefined): string | undefined {
  if (!netmask || !isIPv4(address) || !isIPv4(netmask)) return undefined;
  const ip = ipv4Number(address);
  const mask = ipv4Number(netmask);
  const hostBits = (~mask) >>> 0;
  if (hostBits <= 1) return undefined;
  const broadcast = ipv4String(((ip & mask) | hostBits) >>> 0);
  return broadcast === '255.255.255.255' || broadcast === address ? undefined : broadcast;
}

function artNetBroadcastAddresses(selectedInterface?: string): string[] {
  const destinations = new Set<string>();
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    if (selectedInterface && name !== selectedInterface) continue;
    for (const entry of entries ?? []) {
      const isIpv4 = entry.family === 'IPv4' || (entry.family as string | number) === 4;
      if (!isIpv4 || entry.internal || !isIPv4(entry.address) || entry.address.startsWith('169.254.')) continue;
      const broadcast = directedBroadcastAddress(entry.address, entry.netmask);
      if (broadcast) destinations.add(broadcast);
    }
  }
  return [...destinations].sort();
}

export function listArtNetNetworkInterfaces(): ArtNetNetworkInterface[] {
  const result: ArtNetNetworkInterface[] = [];
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    const candidates = (entries ?? []).filter((entry) =>
      (entry.family === 'IPv4' || (entry.family as string | number) === 4) && !entry.internal && isIPv4(entry.address),
    );
    const selected = candidates.find((entry) => !entry.address.startsWith('169.254.')) ?? candidates[0];
    if (!selected) continue;
    const broadcastAddress = directedBroadcastAddress(selected.address, selected.netmask);
    result.push({
      name,
      address: selected.address,
      ...(broadcastAddress ? { broadcastAddress } : {}),
      label: `${name} · ${selected.address}`,
    });
  }
  return result.sort((left, right) => left.name.localeCompare(right.name));
}

function artNetTargets(lights: LightResource[]): Map<string, ArtNetTarget> {
  const targets = new Map<string, ArtNetTarget>();
  for (const light of lights) {
    if (light.kind !== 'artnet' || !light.artnet) continue;
    const { address, universe } = light.artnet;
    const key = `${address}:${universe}`;
    targets.set(key, { key, address, universe });
  }
  return targets;
}

export function createArtDmxPacket(universe: number, sequence: number, channels: Uint8Array): Buffer {
  if (!Number.isInteger(universe) || universe < 0 || universe > 32767) {
    throw new RangeError('Art-Net Port-Address must be from 0 to 32767.');
  }
  if (channels.length < 2 || channels.length > 512 || channels.length % 2 !== 0) {
    throw new RangeError('ArtDmx data must contain an even number of 2–512 channels.');
  }
  const packet = Buffer.alloc(18 + channels.length);
  packet.write('Art-Net\0', 0, 'ascii');
  packet.writeUInt16LE(0x5000, 8);
  packet[10] = 0;
  packet[11] = 14;
  packet[12] = Math.max(1, Math.min(255, sequence));
  packet[13] = 0;
  packet[14] = universe & 0xff;
  packet[15] = (universe >> 8) & 0x7f;
  packet[16] = (channels.length >> 8) & 0xff;
  packet[17] = channels.length & 0xff;
  Buffer.from(channels).copy(packet, 18);
  return packet;
}

export function createArtPollPacket(): Buffer {
  const packet = Buffer.alloc(14);
  packet.write('Art-Net\0', 0, 'ascii');
  packet.writeUInt16LE(0x2000, 8);
  packet[10] = 0;
  packet[11] = 14;
  packet[12] = 0;
  packet[13] = 0;
  return packet;
}

function mixRgb(from: [number, number, number], to: [number, number, number], progress: number): [number, number, number] {
  return from.map((value, index) => Math.round(value + (to[index] - value) * progress)) as [number, number, number];
}

function rgbValues(color: string): [number, number, number] {
  const hex = color.replace(/^#/, '');
  return [Number.parseInt(hex.slice(0, 2), 16), Number.parseInt(hex.slice(2, 4), 16), Number.parseInt(hex.slice(4, 6), 16)];
}

function hexFromRgb([red, green, blue]: [number, number, number]): string {
  return '#' + [red, green, blue].map((value) => Math.max(0, Math.min(255, value)).toString(16).padStart(2, '0')).join('').toUpperCase();
}

function localNetworkError(error: unknown, selectedInterface = 'Automatic routing'): string {
  const message = error instanceof Error ? error.message : String(error);
  const details = typeof error === 'object' && error !== null
    ? error as { code?: unknown; address?: unknown; port?: unknown }
    : undefined;
  const code = typeof details?.code === 'string' ? details.code : undefined;
  const destination = typeof details?.address === 'string'
    ? `${details.address}${typeof details.port === 'number' ? `:${details.port}` : ''}`
    : undefined;
  if (code === 'EHOSTUNREACH') {
    return `The operating system reports ${destination ? `${destination} is` : 'the destination is'} unreachable from ${selectedInterface}. On macOS, confirm WebGlow has its own permission in System Settings → Privacy & Security → Local Network; another app's permission does not apply to WebGlow. If WebGlow is enabled, check the fixture's current IP and selected interface. (${message})`;
  }
  if (code === 'ENETUNREACH') {
    return `The operating system has no network route to ${destination ?? 'the fixture'} from ${selectedInterface}. Choose the host interface on the fixture's network, and check the fixture address and venue routing. (${message})`;
  }
  if (code === 'EADDRINUSE') {
    return `Art-Net needs UDP port ${ARTNET_UDP_PORT} as both the source and destination port, but the host could not bind it on ${selectedInterface}. Close another WebGlow instance or Art-Net controller and retry. (${message})`;
  }
  if (/EACCES|EPERM|operation not permitted/i.test(message)) {
    return `macOS or the host operating system denied local-network access. Allow WebGlow in Privacy & Security → Local Network, then retry. (${message})`;
  }
  return message;
}

/** Sends ArtDmx frames to configured Art-Net fixtures and ArtPoll on request. */
export class ArtNetOutput {
  private socket?: Socket;
  private socketBindAddress?: string;
  private selectedInterface = ARTNET_AUTO_INTERFACE;
  private currentLights: LightResource[] = [];
  private currentProfiles: DmxFixtureProfile[] = [];
  private activeTargets = new Map<string, ArtNetTarget>();
  private pendingClearTargets = new Map<string, ArtNetTarget>();
  private readonly fadeTransitions = new Map<string, ArtNetFadeTransition>();
  private animationTimer?: ReturnType<typeof setInterval>;
  private animationWritePending = false;
  private writeQueue: Promise<void> = Promise.resolve();
  private sequence = 1;
  private lastError?: string;
  private packetsSent = 0;
  private lastPacketAt?: string;
  private discoveryPacketsSent = 0;
  private lastDiscoveryAt?: string;
  private nextRetryAt = 0;

  constructor(private readonly now: () => number = Date.now, private readonly frameIntervalMs = ARTNET_FRAME_INTERVAL_MS) {}

  /** Updates the saved source interface without sending a new ArtDmx frame. */
  async setInterface(selectedInterface = ARTNET_AUTO_INTERFACE): Promise<void> {
    if (selectedInterface === this.selectedInterface) return;
    this.selectedInterface = selectedInterface;
    this.nextRetryAt = 0;
    this.lastError = undefined;
    await this.closeSocket();
  }

  status(lights: LightResource[], selectedInterface = this.selectedInterface): {
    interfaces: ArtNetNetworkInterface[];
    selectedInterface: string;
    interfaceAvailable: boolean;
    interfaceAddress?: string;
    socketBound: boolean;
    configuredFixtures: number;
    destinations: number;
    packetsSent: number;
    lastPacketAt?: string;
    discoveryPacketsSent: number;
    lastDiscoveryAt?: string;
    lastError?: string;
  } {
    const interfaces = listArtNetNetworkInterfaces();
    const selected = selectedInterface === ARTNET_AUTO_INTERFACE ? undefined : interfaces.find((item) => item.name === selectedInterface);
    return {
      interfaces,
      selectedInterface,
      interfaceAvailable: selectedInterface === ARTNET_AUTO_INTERFACE || Boolean(selected),
      ...(selected ? { interfaceAddress: selected.address } : {}),
      socketBound: Boolean(this.socket),
      configuredFixtures: lights.filter((light) => light.kind === 'artnet' && light.artnet).length,
      destinations: artNetTargets(lights).size,
      packetsSent: this.packetsSent,
      ...(this.lastPacketAt ? { lastPacketAt: this.lastPacketAt } : {}),
      discoveryPacketsSent: this.discoveryPacketsSent,
      ...(this.lastDiscoveryAt ? { lastDiscoveryAt: this.lastDiscoveryAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  async apply(
    lights: LightResource[],
    profiles: DmxFixtureProfile[],
    selectedInterface = ARTNET_AUTO_INTERFACE,
    previousLights: LightResource[] = this.currentLights,
  ): Promise<void> {
    const previousById = new Map(this.currentLights.map((light) => [light.id, light]));
    for (const light of previousLights) previousById.set(light.id, light);
    const nextIds = new Set(lights.filter((light) => light.kind === 'artnet' && light.artnet).map((light) => light.id));
    const now = this.now();
    for (const id of this.fadeTransitions.keys()) {
      if (!nextIds.has(id)) this.fadeTransitions.delete(id);
    }
    for (const light of lights) {
      if (light.kind !== 'artnet' || !light.artnet) continue;
      const previous = previousById.get(light.id);
      if (!previous || previous.kind !== 'artnet') {
        this.fadeTransitions.delete(light.id);
        continue;
      }
      const current = this.applyFadeTransition(previous, now).state;
      const visualChanged = previous.state.on !== light.state.on ||
        previous.state.brightness !== light.state.brightness || previous.state.color !== light.state.color;
      const activeTransition = this.fadeTransitions.has(light.id);
      const fadeChanged = previous.state.fadeMs !== light.state.fadeMs;
      if (visualChanged || (activeTransition && fadeChanged)) {
        if (light.state.fadeMs > 0) {
          this.fadeTransitions.set(light.id, {
            from: { on: current.on, brightness: current.brightness, color: current.color },
            startedAt: now,
            durationMs: light.state.fadeMs,
          });
        } else {
          this.fadeTransitions.delete(light.id);
        }
      } else if (light.state.fadeMs === 0) {
        this.fadeTransitions.delete(light.id);
      }
    }

    const nextTargets = artNetTargets(lights);
    for (const [key, target] of this.activeTargets) {
      if (!nextTargets.has(key)) this.pendingClearTargets.set(key, target);
    }
    for (const key of nextTargets.keys()) this.pendingClearTargets.delete(key);
    this.activeTargets = nextTargets;
    this.currentLights = structuredClone(lights);
    this.currentProfiles = structuredClone(profiles);

    await this.setInterface(selectedInterface);
    this.nextRetryAt = 0;
    this.updateAnimationTimer();
    await this.queueFrameWrite();
  }

  async discover(selectedInterface = this.selectedInterface): Promise<{ sent: number; destinations: string[]; interface: string }> {
    await this.setInterface(selectedInterface);
    this.nextRetryAt = 0;
    try {
      const socket = await this.ensureSocket();
      const selected = selectedInterface === ARTNET_AUTO_INTERFACE
        ? undefined
        : listArtNetNetworkInterfaces().find((item) => item.name === selectedInterface);
      const destinations = artNetBroadcastAddresses(selectedInterface === ARTNET_AUTO_INTERFACE ? undefined : selectedInterface);
      if (!destinations.length) {
        throw new Error('No usable directed-broadcast address is available on the selected network interface.');
      }
      socket.setBroadcast(true);
      const packet = createArtPollPacket();
      for (const destination of destinations) await this.sendPacket(socket, packet, destination);
      this.lastError = undefined;
      this.discoveryPacketsSent += destinations.length;
      this.lastDiscoveryAt = new Date(this.now()).toISOString();
      this.updateAnimationTimer();
      return { sent: destinations.length, destinations, interface: selected?.label ?? 'Automatic route' };
    } catch (error) {
      const message = localNetworkError(error, this.selectedInterfaceLabel());
      this.lastError = message;
      throw new ApiError(502, 'artnet_discovery_failed', `Unable to send Art-Net discovery on UDP port ${ARTNET_UDP_PORT}. Check the selected interface and local-network permission. ${message}`);
    }
  }

  private applyFadeTransition(light: LightResource, now: number): LightResource {
    const transition = this.fadeTransitions.get(light.id);
    if (!transition || light.kind !== 'artnet') return light;
    const progress = Math.min(1, Math.max(0, (now - transition.startedAt) / transition.durationMs));
    if (progress >= 1) {
      this.fadeTransitions.delete(light.id);
      return light;
    }
    const fromBrightness = transition.from.on ? transition.from.brightness : 0;
    const toBrightness = light.state.on ? light.state.brightness : 0;
    const brightness = fromBrightness + (toBrightness - fromBrightness) * progress;
    return {
      ...light,
      state: {
        ...light.state,
        on: brightness > 0,
        brightness,
        color: hexFromRgb(mixRgb(rgbValues(transition.from.color), rgbValues(light.state.color), progress)),
      },
    };
  }

  private async queueFrameWrite(): Promise<void> {
    const write = this.writeQueue.catch(() => undefined).then(() => this.writeCurrentFrames());
    this.writeQueue = write;
    await write;
  }

  private async writeCurrentFrames(): Promise<void> {
    if (this.nextRetryAt > this.now()) return;
    const targets = new Map([...this.activeTargets, ...this.pendingClearTargets]);
    if (!targets.size) {
      this.updateAnimationTimer();
      return;
    }
    try {
      const socket = await this.ensureSocket();
      const now = this.now();
      const renderedLights = this.currentLights.map((light) => this.applyFadeTransition(light, now));
      const packets = [...targets.values()].map((target) => {
        const channels = buildArtNetUniverse(renderedLights, this.currentProfiles, target.address, target.universe, now);
        const packet = createArtDmxPacket(target.universe, this.nextSequence(), channels);
        return { target, packet };
      });
      await Promise.all(packets.map(({ target, packet }) => this.sendPacket(socket, packet, target.address)));
      const sentKeys = packets.map(({ target }) => target.key);
      this.packetsSent += sentKeys.length;
      this.lastPacketAt = new Date(now).toISOString();
      for (const key of sentKeys) {
        if (!this.activeTargets.has(key)) this.pendingClearTargets.delete(key);
      }
      this.lastError = undefined;
      this.nextRetryAt = 0;
      this.updateAnimationTimer();
    } catch (error) {
      const message = localNetworkError(error, this.selectedInterfaceLabel());
      this.lastError = message;
      this.nextRetryAt = this.now() + 2_000;
      throw new ApiError(502, 'artnet_output_failed', `Art-Net output failed on UDP port ${ARTNET_UDP_PORT}. ${message}`);
    }
  }

  private selectedInterfaceLabel(): string {
    const selected = this.selectedInterface === ARTNET_AUTO_INTERFACE
      ? undefined
      : listArtNetNetworkInterfaces().find((item) => item.name === this.selectedInterface);
    return selected?.label ?? 'Automatic routing';
  }

  private nextSequence(): number {
    const value = this.sequence;
    this.sequence = value >= 255 ? 1 : value + 1;
    return value;
  }

  private async ensureSocket(): Promise<Socket> {
    const interfaces = listArtNetNetworkInterfaces();
    const selected = this.selectedInterface === ARTNET_AUTO_INTERFACE ? undefined : interfaces.find((item) => item.name === this.selectedInterface);
    if (this.selectedInterface !== ARTNET_AUTO_INTERFACE && !selected) {
      throw new ApiError(409, 'artnet_interface_unavailable', `Network interface "${this.selectedInterface}" is not currently available. Choose another interface in Settings.`);
    }
    const bindAddress = selected?.address ?? '0.0.0.0';
    if (this.socket && this.socketBindAddress === bindAddress) return this.socket;
    await this.closeSocket();
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    try {
      await new Promise<void>((resolve, reject) => {
        let bound = false;
        const onError = (error: Error) => {
          if (!bound) reject(error);
          else this.lastError = localNetworkError(error, this.selectedInterfaceLabel());
        };
        socket.on('error', onError);
        // Art-Net requires UDP 6454 as both the source and destination port.
        socket.bind({ address: bindAddress, port: ARTNET_UDP_PORT }, () => {
          try {
            socket.setBroadcast(true);
            bound = true;
            this.socket = socket;
            this.socketBindAddress = bindAddress;
            resolve();
          } catch (error) {
            reject(error);
          }
        });
      });
      return socket;
    } catch (error) {
      try { socket.close(); } catch { /* Socket creation or bind failed before it could be opened. */ }
      throw error;
    }
  }

  private async sendPacket(socket: Socket, packet: Buffer, address: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      socket.send(packet, ARTNET_UDP_PORT, address, (error) => error ? reject(error) : resolve());
    });
  }

  private updateAnimationTimer(): void {
    if (!this.activeTargets.size && !this.pendingClearTargets.size) {
      this.stopAnimationTimer();
      return;
    }
    if (this.animationTimer) return;
    this.animationTimer = setInterval(() => {
      if (this.animationWritePending) return;
      this.animationWritePending = true;
      void this.queueFrameWrite()
        .catch(() => undefined)
        .finally(() => { this.animationWritePending = false; });
    }, this.frameIntervalMs);
    this.animationTimer.unref?.();
  }

  private stopAnimationTimer(): void {
    if (this.animationTimer) clearInterval(this.animationTimer);
    this.animationTimer = undefined;
  }

  private async closeSocket(): Promise<void> {
    const socket = this.socket;
    this.socket = undefined;
    this.socketBindAddress = undefined;
    if (!socket) return;
    await new Promise<void>((resolve) => {
      try { socket.close(() => resolve()); } catch { resolve(); }
    });
  }

  async close(): Promise<void> {
    this.stopAnimationTimer();
    this.fadeTransitions.clear();
    await this.writeQueue.catch(() => undefined);
    await this.closeSocket();
  }
}
