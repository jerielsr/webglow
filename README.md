# WebGlow

WebGlow turns a phone, tablet, or any modern browser into an API-controlled light display, and can also bring physical WLED, uDMX DMX, and Art-Net fixtures into the same fixture sheet. The base URL is the audience join page; the password-protected operator console lives at `/admin` and provides fixture selection, saved fixture groups, touch-first masters, faders, fades, patterns, chases, editable cues, reusable show hits, and timecode playback. The REST API remains available for Home Assistant and other automation. Audience guest cues and scalable phone hits can be prepared before people join and are applied as displays connect. Updates reach open displays live over WebSocket and survive container restarts.

Home Assistant and Bitfocus Companion integrations remain future work. Art-Net output is included: WebGlow sends ArtDmx packets directly to configured fixture addresses over UDP.

> [!IMPORTANT]
> A web page cannot reliably change a phone or tablet's physical backlight level. `brightness` controls the brightness of the pixels WebGlow renders; set the device's hardware brightness manually for maximum light output.

## Run as a macOS app

WebGlow ships as a native SwiftUI macOS app with a WKWebView console and its local service bundled inside; it does not use Electron, Docker, or a separately installed Node.js runtime. The universal app runs natively on Intel and Apple Silicon Macs (macOS 12.3 or newer), opens the operator console in its own window, and keeps application data under `~/Library/Application Support/WebGlow`. It listens on port `1828` by default and on the Mac's network interfaces so phones, WLED devices, Art-Net fixtures, and other controllers on the same reachable LAN can connect. The first launch may ask macOS to allow local network access and incoming connections.

Download the universal `WebGlow-<version>-macOS-universal.dmg` from [GitHub Releases](https://github.com/jerielsr/webglow/releases/latest), open it, and drag WebGlow into Applications. Pushing a version tag such as `v0.2.0` runs the native macOS packaging workflow and attaches the DMG to that release; running that workflow manually makes a downloadable Actions artifact. The app bundle contains Intel (`x64`) and Apple Silicon (`arm64`) service runtimes, USB bindings, and Cloudflare Tunnel connector. If macOS says the app cannot be verified, use **System Settings → Privacy & Security → Open Anyway** only if you trust the DMG source. Public distribution without that warning requires signing and notarizing the app with an Apple Developer identity; the repository build is not configured with signing credentials.

To build the DMG yourself on a Mac, install Node.js `22.18` or newer and the Xcode Command Line Tools, clone this repository, then run:

```sh
npm ci
npm run desktop:mac
```

The universal DMG is written to `release/`. The build downloads and embeds the Node.js and Cloudflare Tunnel runtimes, so end users do not need either installed. Building the macOS package should be done on macOS. To build and open the native app from the checkout during development, use `npm run desktop:dev`.

On first launch, create the portal account in the app window. Sign in to the operator console at `/admin` with this username and password; a Bearer token is not needed for portal sign-in. The selected microphone is used locally for timecode only; audio is not sent to guest display devices. Go to **Settings → Permissions** and choose **Request all available permissions** to request microphone access and send Art-Net discovery traffic, which can trigger macOS Local Network access. Fullscreen remains user-activated on a display page; screen wake is requested automatically where supported. Go to **Settings → SMPTE / LTC input**, choose a Mac microphone or connected audio interface, choose a frame rate, and start the monitor. Feed LTC audio into that input, wait for the lock indicator, then arm LTC in **Control → Timecode show**. Frame rates are 23.976, 24, 25, 29.97 drop-frame, 29.97 non-drop-frame, and 30 fps. Cue timelines can be prepared manually or captured from the live clock, then placed on the project/show timecode. **Play test** uses the same placed timeline without requiring an LTC source. Cue triggers are initiated when the corresponding frame is received; actual light output still depends on the Mac, network, and display, WLED, or Art-Net response time.

When moving between Wi-Fi networks, WebGlow now falls back to listening on all interfaces if a saved interface-specific address is no longer assigned, and it refreshes an obsolete private-LAN public URL to the current network address. If the Mac and phones/devices are on the same LAN, they can use that current address. This cannot make devices on a different private network reachable: use a VPN or the bundled Cloudflare Tunnel for remote access, and ensure WLED fixtures themselves are reachable from the Mac running WebGlow. If **Allowed client networks** is restricted to your home subnet, add the current subnet or remove that restriction. Guest Wi-Fi client isolation, VLAN rules, macOS Firewall settings, and stale fixture IP addresses can still block traffic.

After portal sign-in, use **Settings → API & PWA** to generate, reveal, copy, or rotate the API Bearer token for external clients such as Companion. A Settings-managed token is stored in the local settings file with owner-only permissions and overrides `WEBGLOW_API_TOKEN`; clearing it falls back to that environment variable if set. The portal itself continues to use the username and password session. Under **Settings → Portal access**, generate and save a password recovery key somewhere safe. The **Forgot password?** link on the sign-in screen uses that key; WebGlow does not send reset email. `WEBGLOW_PASSWORD_RESET_TOKEN` remains supported as an environment fallback when no Settings-managed recovery key is saved.

**Settings → Networking & logs** lets you save the listener bind address and HTTP/HTTPS ports (applied after restarting WebGlow), restrict incoming requests to exact IPs or IPv4 CIDR ranges, set browser CORS origins, and adjust WLED request timeouts. Environment listener variables override saved listener values. The same page shows a bounded in-memory log of inbound API requests, WLED output failures/recovery, and Art-Net discovery; request bodies, query strings, and credentials are not logged. Use **Clear** on the programmer to restore the active cue when one is live; with no cue playing, it sets all fixtures to off/zero and removes saved palette, effect, media, and layer data.

For DMX, connect the uDMX USB adapter to the Mac running WebGlow. Check detection in **Settings → DMX / Art-Net**, then create and patch fixtures in **Setup** using a profile and a non-overlapping address. The built-in **Generic Frontlight (1-channel dimmer)** preset exposes only intensity; colour and effect controls are unavailable for that profile. The built-in Stairville LED PAR 64 profile is five channels in the requested order: Operation Mode, Red, Green, Blue, Speed. WebGlow also lets you build custom profiles and define operation-mode values from the fixture's manual. Art-Net fixtures use the same profiles; choose the host network interface in **Settings → DMX / Art-Net**.

The timecode workflow separates per-song cue timelines from the project/show timeline that places them, a structure also discussed in [FreeShow's timecode feature request](https://github.com/ChurchApps/FreeShow/issues/1877).

In **Control → Song timeline**, create or select a show, then start its song clock to timestamp manual lighting triggers and live programmer changes from zero without an LTC source. Use **Replace & record section** to punch in a selected time range while preserving the rest of the song. Fixture selection can include physical fixtures and joined phones together; a selected phone section or individual phone IDs can be combined with the physical selection. Each cue stack also has its own record/play clock; it can record cue GO, chase, hit, macro, flash, blackout, and programmer snapshot events. Stack timelines can loop, follow another stack, and be placed on a show timeline so their events follow the master timecode clock.

Drag saved cues, cue stacks, chases, hits, or macros onto a show track. Drag markers to move or resize events, Shift-click or Command/Ctrl-click to select several, and use Copy, Paste at position, Duplicate, quantise, ripple editing, or proportional time stretching. The display can switch between SMPTE, minutes and seconds, milliseconds, bars and beats, or beat-relative positions. Snapping supports frames, a millisecond grid, beats, bars, and markers. Recorded programmer snapshots preserve the target fixtures and output state, so colour and intensity moves can be edited as timeline events.

Shows can be renamed, duplicated, looped, triggered manually or automatically, saved as templates, and placed more than once on the master project timeline. Dragging a show changes its project placement while keeping its internal cue positions relative to its own zero. The project timeline can overlap shows, add gaps, expand a show's internal events, and scrub its playhead. LTC settings include input offset, auto-arm, signal-loss behavior, and seek behavior; **Reconstruct state** reapplies the look expected at the new position after seeking. Chases have editable steps and live transport controls, while hits support restart, ignore, queue, extend, and overlap retrigger policies.

## Showfiles

Use **Settings → Showfile** to export the current cues and cue stacks, timecode timelines, configured fixtures and their current output, custom DMX/Art-Net fixture profiles, plus audience-section and fixture-sheet ordering. The optional media checkbox embeds media currently referenced by fixture states or cues into the same `.wgshow` file (up to 200 MB total), so the file can be moved to another WebGlow install without a separate media folder.

Loading a showfile replaces configured fixtures, cues/stacks, timecode timelines, and the included section/order preferences. QR-registered guest lights, saved fixture groups, portal account credentials, server/API settings, and unrelated media-library assets are preserved. WLED and Art-Net fixtures from the imported show may receive the saved output state. The Art-Net interface choice remains local to each installation. The authenticated API is `GET /api/v1/showfile?includeMedia=true` to export with referenced media, and `PUT /api/v1/showfile` to load a showfile.

## Docker deployment

The standard [compose.yaml](./compose.yaml) is intentionally a source-build file. For a local Docker deployment, **clone, then build locally**—do not run `docker compose pull` against this file. The separate image-only [compose.portainer.yaml](./compose.portainer.yaml) is for Portainer after the publish workflow has produced an image.

On the Docker host, clone your repository, create an environment file, and choose strong, separate secrets for automation and password recovery:

```sh
git clone https://github.com/jerielsr/webglow.git webglow
cd webglow
cp .env.example .env
# Edit .env and replace both generated-secret placeholders with long random values.
```

Build and start the stack:

```sh
docker compose --env-file .env up --build --detach
```

Audience members join at `http://<server-ip>:1828` or, when enabled, `https://<server-ip>:18443`; open the operator console at the same address followed by `/admin`. Its lights, settings, cues, command history, and uploaded media live in the named Docker volume `webglow-data`.

### HTTPS for phone and tablet displays

The Compose deployments start HTTPS on port `18443` by default, alongside the existing HTTP/API port `1828`. The Mac app also starts this HTTPS listener. HTTPS requests and WebSockets use the same application routes as HTTP. Set `WEBGLOW_HTTPS_ENABLED=false` to turn the HTTPS listener off.

When no custom certificate is configured, WebGlow creates a private local certificate authority and an IP/domain-matched server certificate, then stores them under the persistent data directory. The generated server certificate includes the host's visible network IP addresses, `localhost`, the machine hostname, any hostname in `WEBGLOW_PUBLIC_URL`, and names listed in `WEBGLOW_TLS_HOSTS`. WebGlow also learns the host from incoming HTTP requests and refreshes its local certificate, so the first visit to the portal on the LAN teaches it the Docker host's LAN IP. To prepare names before the first visit or to add a DNS hostname, configure them before starting the stack, for example:

```dotenv
WEBGLOW_PUBLIC_URL=https://192.168.1.20:18443
WEBGLOW_TLS_HOSTS=192.168.1.20,lights.example.org
```

The HTTPS certificate will match those names, but the generated local CA is not trusted by phones and browsers automatically. In **Settings → Server & API**, download the WebGlow CA certificate and install/trust it on each client device to remove the browser warning; the page also displays its SHA-256 fingerprint for verification. For a seamless guest experience without installing a CA on every phone, provide a publicly trusted certificate for a domain you control. A trusted custom cert must cover the exact host in the public URL and include its certificate chain.

To use a custom PEM certificate and key in Docker, mount their host directory read-only into the container (for example `/absolute/path/certs:/certs:ro` in the Portainer stack), then set:

```dotenv
WEBGLOW_TLS_CERT_FILE=/certs/fullchain.pem
WEBGLOW_TLS_KEY_FILE=/certs/privkey.pem
WEBGLOW_PUBLIC_URL=https://lights.example.org:18443
```

If HTTPS is enabled, WebGlow's generated join and display links use HTTPS. Existing HTTP access remains available on port `1828`, so HTTP-based automations can continue to work. If you save a public URL for a different hostname without opening WebGlow through that hostname over HTTP, restart WebGlow so it can refresh the generated certificate SANs from the saved URL.

### Cloudflare Tunnel remote access

WebGlow can run a remotely managed Cloudflare Tunnel connector from **Settings → Server & API → Cloudflare Tunnel**. In the Cloudflare dashboard, create a tunnel under **Networking → Tunnels**, then add a **Published application** route for your domain with the service URL `http://127.0.0.1:1828`. Paste the tunnel's connector token into WebGlow, save, and connect. Set the same public HTTPS origin in the **Public application URL** field so guest QR codes and fixture URLs use the Cloudflare hostname. Optionally enable automatic tunnel startup.

The token is persisted in the WebGlow settings file, which is written with owner-only file permissions, and is never returned by its API. The connector uses Cloudflare's `TUNNEL_TOKEN` environment variable instead of a command-line argument. The Docker image and native macOS app include `cloudflared`. Cloudflare Tunnel publishes the app over HTTPS without requiring a venue router change, but protect the WebGlow portal with its username/password and consider a Cloudflare Access policy if the portal itself should not be public. See Cloudflare's [tunnel setup guide](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/) and [cloudflared downloads](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/).

Useful lifecycle commands:

```sh
# Confirm the container and its health state.
docker compose --env-file .env ps

# Follow application logs.
docker compose --env-file .env logs --follow

# Update after pulling newer source from your Git remote.
git pull --ff-only
docker compose --env-file .env up --build --detach

# Stop the service without deleting saved lights.
docker compose --env-file .env down
```

To use another host port, set `WEBGLOW_PORT` in `.env`; for example `WEBGLOW_PORT=8088` serves WebGlow on port `8088` while it continues to listen on port `1828` inside the container.

### Deploy as a Portainer stack

Portainer Git stacks should pull a prebuilt image rather than try to execute Compose `build:` steps. The image-only [compose.portainer.yaml](./compose.portainer.yaml) is provided for that purpose; [compose.yaml](./compose.yaml) remains the local source-build file.

#### Publish the image once

The included [publish-image.yml](./.github/workflows/publish-image.yml) GitHub Actions workflow builds `linux/amd64` and `linux/arm64` images and publishes them to GitHub Container Registry as `ghcr.io/jerielsr/webglow` whenever `main` is pushed. It adds `latest`, branch, tag, and commit-SHA tags.

After pushing this repository to `main`:

1. Wait for the **Publish container image** GitHub Actions workflow to finish successfully.
2. Open the repository's **Packages** page and make the `webglow` container package public, or configure GHCR registry credentials in Portainer if you want to keep it private.
3. Confirm the first image is available with:

   ```sh
   docker pull ghcr.io/jerielsr/webglow:latest
   ```

The workflow is included in this repository, but it cannot publish an image until these changes are committed and pushed. If you fork the repository or use another registry, set `WEBGLOW_IMAGE` to your image name in `.env` or Portainer instead.

#### Portainer steps

These steps target a Docker Standalone endpoint. In a Swarm deployment, the named volume is local to a node; use shared storage or pin the service to a suitable node before relying on it for persistent light state.

1. Push this repository to a Git server that the Portainer host can reach.
2. In Portainer, select **Stacks** → **Add stack** → **Repository**.
3. Give the stack a name such as `webglow`, enter the repository URL and branch, and set the compose path to `compose.portainer.yaml`.
4. Add stack environment variables:

   | Variable | Value |
   | --- | --- |
   | `WEBGLOW_API_TOKEN` | Optional automation/API Bearer token; use a long random value, for example the output of `openssl rand -hex 32`. |
   | `WEBGLOW_PASSWORD_RESET_TOKEN` | A different long random recovery secret used only to reset the portal password. |
   | `WEBGLOW_PORT` | `1828`, or the host port you want to expose. |
   | `WEBGLOW_HTTPS_ENABLED` | `true` by default; set to `false` to disable HTTPS. |
   | `WEBGLOW_HTTPS_PORT` | `18443` by default; HTTPS port inside the container. |
   | `WEBGLOW_HTTPS_HOST_PORT` | `18443` by default; host-facing port. Use `443` only when it is free, then configure the public URL without a port. |
   | `WEBGLOW_PUBLIC_URL` | Optional full public URL, e.g. `https://lights.example.org:18443`; it also contributes its host to the generated certificate. |
   | `WEBGLOW_TLS_HOSTS` | Optional comma-separated DNS names/IPs to include in the generated certificate, especially the Docker host's LAN IP. |
   | `WEBGLOW_TLS_CERT_FILE` / `WEBGLOW_TLS_KEY_FILE` | Optional custom PEM certificate and private-key paths. Add a read-only bind mount for the certificate directory (e.g. `/srv/webglow/certs:/certs:ro`). |
   | `WEBGLOW_CORS_ORIGIN` | Optional; keep `*` for the default or set your controller's exact origin. |
   | `WEBGLOW_IMAGE` | Optional; defaults to `ghcr.io/jerielsr/webglow`. Set this for a fork or another registry. |
   | `WEBGLOW_IMAGE_TAG` | Optional; defaults to `latest`. Pin a version tag for controlled upgrades. |

5. Deploy the stack. Portainer pulls the image, creates the persistent `webglow-data` volume, and publishes HTTP on `1828` and HTTPS on `18443` by default.

For an equivalent command-line deployment after the image exists:

```sh
docker compose --env-file .env -f compose.portainer.yaml pull
docker compose --env-file .env -f compose.portainer.yaml up --detach
```

For updates, push a new image and use Portainer's **re-pull image and redeploy** option (or its Git/registry update automation). Do not delete the `webglow-data` volume during a normal redeploy: it holds the light state, cues, settings, command history, and media library.

Join audience displays at `http://<server-ip>:1828` or `https://<server-ip>:18443`; open the operator console at `/admin` on that host. On its first visit, create the portal username and password. **Control** is the live console programmer and cue stack; **Timelines** is a dedicated wide workspace for song-relative and project-absolute timecode editing; **Setup** creates and manages fixtures; **Monitor** provides process, host, traffic, display-socket, and guest activity diagnostics; **Settings** contains server, container, account, public URL, and Cloudflare Tunnel settings. Programmer and master changes are sent live after a short input debounce, so an Apply action is not required. The portal uses client-side navigation and includes a PWA manifest/service worker, so moving between these views does not reload the application.

```sh
curl --request POST http://localhost:1828/api/v1/lights \
  --header 'Authorization: Bearer replace-with-a-long-random-token' \
  --header 'Content-Type: application/json' \
  --data '{"id":"kitchen-tablet","name":"Kitchen tablet"}'
```

Example response:

```json
{
  "light": {
    "id": "kitchen-tablet",
    "name": "Kitchen tablet",
    "kind": "display",
    "state": {
      "on": false,
      "brightness": 100,
      "color": "#FFFFFF",
      "pattern": "solid",
      "speed": 50,
      "fadeMs": 0,
      "phaseOffset": 0,
      "patternStartedAt": 1760000000000
    },
    "revision": 0,
    "updatedAt": "2026-01-01T00:00:00.000Z"
  },
  "displayPath": "/display/kitchen-tablet"
}
```

Open `http://<server-ip>:1828/display/kitchen-tablet` on the device. The light starts off deliberately, avoiding a surprise bright screen. Tap the small `i` button to enter fullscreen or request Wake Lock; both features require a user gesture and can vary by browser.

### Add a WLED fixture

In **Setup**, select **WLED device**, enter its reachable base address (for example, http://wled.local) and segment number, then connect it. WebGlow checks the device's JSON API before saving it, reads its current output, and learns the effect IDs available on that WLED build. The fixture then appears alongside web displays and receives programmer, batch, chase, blackout, restore, and cue commands.

The same operation is available to an automation controller:

~~~
curl --request POST http://localhost:1828/api/v1/lights \
  --header 'Authorization: Bearer replace-with-a-long-random-token' \
  --header 'Content-Type: application/json' \
  --data '{"id":"garden-pixels","name":"Garden pixels","kind":"wled","wled":{"url":"http://wled.local","segment":0}}'
~~~

WebGlow uses WLED's documented JSON API at /json and /json/state; the WLED device must be reachable from the WebGlow container. A WLED fixture is a physical output, so it does not have a display URL. Use **Refresh WLED** in Setup to pull its current state back into the console. Each programmer, chase, batch, and cue action uses one shared effect clock; browser displays receive the same start time and WLED fixtures receive the same WLED effect timebase, so effects remain phase-aligned.

To run a WLED preset, choose **Presets** on that fixture in Setup, refresh the saved preset list, and select a preset. WebGlow displays the preset's WLED ID and saved name. Use **Turn preset off** to clear it; WebGlow sets the segment to WLED's Solid effect, so the next programmer colour or effect applies across the strip rather than leaving the previous preset active. The controller API can list presets and the current preset with `GET /api/v1/lights/:lightId/wled/presets`, apply one with `POST /api/v1/lights/:lightId/wled/preset` and `{"presetId":3}`, or clear it with `{"presetId":null}`. Preset changes are sent to the individual WLED fixture and do not block output to other fixtures if a WLED device is unreachable.

### Song timeline triggers and playback faders

In **Playback**, create a song timeline and record or place cue, cue-stack, chase, and HIT events against its time. The timeline markers can be dragged to retime events; the event list also accepts exact time positions. To start a saved timeline from FreeShow, right-click its song card, generate its trigger key, and send a JSON message to the displayed shared URL (`/api/v1/`) with `triggerToken`. Add `positionMs` to begin inside the song—for example, `{"triggerToken":"<timeline-key>","positionMs":42000}` starts at 42 seconds and skips earlier events. FreeShow can use the same URL for cues, HITs, timelines, and playback faders because each item has a separate trigger key. For direct controller access, `POST /api/v1/timecode/sequences/:sequenceId/playback` accepts `{"action":"go","positionMs":42000}` and also supports `pause`, `resume`, and `stop`.

Recording started through `POST /api/v1/timecode/recording/start` captures authenticated API-triggered cues, HITs, and other output actions at the internal or incoming LTC position. Update LTC position with `POST /api/v1/timecode/recording/position` and finish with `POST /api/v1/timecode/recording/stop`; edit the resulting song events by dragging them on the timeline.

Use **Fader Deck** to assign cue stacks or HITs to up to 16 operator faders. Cue stacks can stay live together: `PATCH /api/v1/cue-stacks/:stackId` with `{"mixMode":"ltp","master":80}` configures the stack's dimmer arbitration and intensity master. LTP uses the latest stack level; HTP lets the highest active stack level win. Colour, effect, and media attributes continue to use latest-takes-priority. Each stack fader provides GO, Back, pause/resume for cue-follow timing, release, an LTP/HTP selector, and a master slider; HIT faders provide GO and release. `GET/PUT /api/v1/playback/faders` reads/assigns slots, and `POST /api/v1/playback/faders/:faderId/control` operates a fader. Right-click a fader to show its exact API calls or generate its FreeShow key.

### Patch an Art-Net fixture

In **Setup**, choose **Art-Net fixture**, enter the fixture/node's unicast IPv4 address, Art-Net universe (Port-Address `0–32767`), a fixture profile, and its channel start address (`1–512`). Profiles and programmer controls are shared with uDMX. In **Settings → DMX / Art-Net**, choose **Automatic routing** or bind Art-Net output to a detected network interface. WebGlow sends ArtDmx frames to each fixture on UDP port `6454` and refreshes configured universes at 25 frames per second. **Send Art-Net discovery** sends ArtPoll broadcasts and can trigger macOS Local Network permission.

The host and fixture must be able to exchange UDP `6454`; VLAN rules, Wi-Fi client isolation, and firewall or broadcast policies may block it. A successful UDP send only means the local socket accepted the packet—it does not confirm the fixture received or acted on it. Use **Settings → Permissions → Request all available permissions** to request microphone access and trigger the local-network request. Fullscreen and Screen Wake Lock are handled by the relevant display page, not as app-wide permission prompts.

Create a fixture through `POST /api/v1/lights` with a profile and address:

```json
{
  "kind": "artnet",
  "name": "Front wash",
  "artnet": {
    "address": "192.168.1.50",
    "universe": 0,
    "profileId": "stairville-led-par-64-5ch",
    "startAddress": 1
  }
}
```

Use `PATCH /api/v1/settings` with `{"artnetInterface":"en0"}` to select a detected interface (or `"auto"` for automatic routing). `GET /api/v1/artnet/status` reports interfaces, configured outputs, packet counts, and send errors; `POST /api/v1/artnet/discover` sends an ArtPoll; `PATCH /api/v1/lights/:lightId/artnet-patch` updates an existing fixture's address, universe, profile, or channel start.

### Patch a uDMX fixture

DMX output is optional: browser lights, WLED, guest registration, and the programmer work without an adapter. Connect the original uDMX adapter (USB ID `16c0:05dc`) to the machine running WebGlow. In **Settings → DMX / Art-Net**, check adapter detection and output diagnostics. In **Setup**, choose a DMX fixture, select a profile, and type its start address, or open **Patch by channel** and drag a fixture onto the 512-channel grid (touch users can select a fixture and tap its start channel). Existing fixtures can be moved without deleting them. The fixture appears in the same programmer and cue workflows as browser and WLED fixtures. WebGlow sends only through the highest patched channel using the adapter's vendor `SetChannelRange` request described in [uDMX_cmds.h](https://github.com/mirdej/udmx/blob/master/common/uDMX_cmds.h). Dynamic effects refresh at 25 frames per second with a shared clock; unpatched addresses in the sent range are zeroed. Its profile maps operation mode, RGB, dimmer, speed, and fixed channels to the fixture's channel layout; custom operation-mode mappings use values in the fixture's manual, entered as `pattern=value` pairs.

The Program fixture sheet has named layout pages. Drag a fixture by its grip to arrange it; a live drag preview follows the pointer and the tile moves as soon as you release. Drag the ↘ corner handle to resize a tile in both width and height. Use **＋ Page** to create alternate arrangements, and drag a fixture from the library (or onto another page tab) to include it on another page. A fixture may appear on multiple pages; these pages, positions, and sizes are stored in application settings. The numbered group pool recalls a configured fixture group with one click. Use **Store or edit groups** to store the current selection or replace group members; right-click a group, fixture, or page to rename/delete it and open its API calls. **Group on/off** toggles output without changing the current look. The programmer colour panel offers a native colour well plus synchronized RGB and HSI sliders and numeric values.

The fixed console footer shows the active cue and keeps **Program fade**, **Clear**, **Kill cue**, **Back**, and **GO** available from every view. Its **Masters** popover shows current Grand, Rate, and Fade values at a glance and opens the master faders, presets, and playback controls. **Clear** (or **Esc**) clears the live programmer and restores each touched fixture to the output captured before its unrecorded change—normally the active cue—using the selected Program fade time. **Kill cue** fades the current cue's targets out using that cue's programmed fade-out, cancels its pending follow-on, and keeps its stack position for GO/Back. Cue fades remain independent of Program fade.

In **Program → Quick effects**, select a ready-made chase, fixed-dimmer colour chase, multi-colour dimmer chase, rainbow, breathe, sparkle, strobe, ramp, or **Screen look**. Screen look expands the media and visual-layer controls inside **Live output**, where you can apply a GIF, image, video, or procedural pattern such as a moving light bar with top/bottom and left/right travel directions. Lighting effects apply live to selected fixtures (or all fixtures when none are selected) and can be saved into a cue. If macOS reports that the uDMX device did not respond (`0xe00002ed`), reconnect the adapter and make sure another lighting application is not using it; this is an IOKit “device not responding” status, not a WebGlow account or browser permission error.

The built-in Stairville profile is five channels in this order: Operation Mode, Red, Green, Blue, Speed. Fixture variants can use different channel order or mode ranges, so verify that the fixture is set to the matching five-channel personality. If it differs, create a custom profile rather than patching against a different channel mode.

The uDMX design is bus-powered and lacks galvanic isolation; its manufacturer warns that wiring faults can damage the USB host. Use the safety precautions documented by [Anyma](https://www.anyma.ch/research/udmx/). Docker needs direct access to the USB device: on a Linux Docker host, find its current device node (for example with `lsusb` and `ls -l /dev/bus/usb/001/004`), then add a `devices:` mapping under the `webglow` service in the Compose/Portainer stack, replacing that example path with the actual node on the Docker host:

```yaml
devices:
  - /dev/bus/usb/001/004:/dev/bus/usb/001/004
```

Grant the container's `node` user read/write access to that USB device using the host's udev/group permissions; the USB bus/device number can change after reconnecting. Docker Desktop on macOS does not expose an attached USB adapter to containers by default, so use the native macOS app when the adapter is plugged into a Mac.

API endpoints:

```text
GET    /api/v1/dmx/status
GET    /api/v1/dmx/profiles
POST   /api/v1/dmx/profiles
PATCH  /api/v1/dmx/profiles/:profileId
DELETE /api/v1/dmx/profiles/:profileId
PATCH  /api/v1/lights/:lightId/dmx-patch
GET    /api/v1/artnet/status
POST   /api/v1/artnet/discover
PATCH  /api/v1/lights/:lightId/artnet-patch
```

Create a fixture through `POST /api/v1/lights` with a patch profile and address:

```json
{
  "id": "front-par",
  "name": "Front PAR",
  "kind": "dmx",
  "dmx": {
    "profileId": "stairville-led-par-64-5ch",
    "startAddress": 1
  }
}
```

### Audience guest lights

For an audience, open **Settings** → **Audience** and enable guest registration. Open the separate **Phone screens** settings category to choose **Individual** for absolute per-phone control or **Scalable** for section groups. Configure the section names and order there. In Scalable mode, joined phones appear as section tiles plus one separate **All joined phones** group tile; each tile previews current content. Joined phone screens stay separate from physical fixtures in the Program fixture sheet. This guest flow does not require uDMX hardware.

Guest devices keep an opaque browser token so they can return to the same fixture without registering again during **Settings → Audience → Remember this device for**. Their light is retained at least until that grace period expires, even if automatic inactive-guest cleanup is configured for a shorter interval. From the display information button, a guest can choose **Leave and remove my light** to deregister their fixture and clear the saved browser profile.

Display pages request the browser Screen Wake Lock automatically where available. If the browser requires a gesture, a small **Keep screen awake** button appears on the display; the same control remains in the display information panel. Wake Lock requires HTTPS in browsers that enforce secure contexts and may be released by the operating system, so it cannot be guaranteed on every device. Cloudflare Tunnel is one way to provide the HTTPS URL; avoid hidden looping media as a workaround.

Guest registration is closed by default and is rate-limited to 12 registrations per source network every 10 minutes. Close it once everyone has joined. The **Masters** panel shows registered and active guest counts, active guest WebSocket connections, WebSocket data sent to guest displays, and the persisted state footprint for guest fixtures. This makes it practical to watch audience participation without exposing the portal login or API bearer token.

In **Settings**, command-history retention can be set to all, one year, one month, one week, or one day; shortening retention permanently removes older entries, and the panel reports its on-disk footprint. The command line's **History** control opens the retained operator log in pages. Optional guest cleanup removes QR-created fixtures after their display has been absent for the selected inactivity period. In Program, save configured fixtures as named groups for repeatable selection and quick group on/off. Cue targets can be set to **Audience guests · now & future**, so audience looks can be recorded before anyone joins. Turn on effect scaling to redistribute a running effect as guests join or leave.

The **Display media library** accepts JPEG, PNG, WebP, GIF, MP4, and WebM uploads up to 40 MB. It includes built-in animated star, moving stripes, and Christmas tree GIF presets. Images, animated GIFs, and muted/looping videos are hosted in the persistent `DATA_DIR/media` folder and loaded by browser displays from their WebGlow URL. Video supports HTTP byte ranges and long-lived browser caching; the image/video bytes are not sent inside lighting WebSocket messages. To keep audience Wi‑Fi responsive, use short, low-resolution clips. Record an audience-only cue with **Audience guests · now & future** to pre-program devices that have not joined yet. Choose **All fixtures · now & future** when the cue should include venue fixtures as well. **Scale effects as fixtures join** recalculates phase offsets whenever the active cue is run or the applicable fixture roster changes. Use **Load** on a cue row to put its saved values into the programmer without changing live output, then choose **Update** to select Merge, Overwrite, or Remove selected fixtures.

## Control it

Turn the display on with a solid cyan output:

```sh
curl --request PATCH http://localhost:1828/api/v1/lights/kitchen-tablet \
  --header 'Authorization: Bearer replace-with-a-long-random-token' \
  --header 'Content-Type: application/json' \
  --data '{"on":true,"brightness":75,"color":"#00D9FF","pattern":"solid"}'
```

Try a pattern:

```sh
curl --request PATCH http://localhost:1828/api/v1/lights/kitchen-tablet \
  --header 'Authorization: Bearer replace-with-a-long-random-token' \
  --header 'Content-Type: application/json' \
  --data '{"pattern":"rainbow","speed":35}'
```

Turn it off without losing its colour, brightness, or pattern settings:

```sh
curl --request PATCH http://localhost:1828/api/v1/lights/kitchen-tablet \
  --header 'Authorization: Bearer replace-with-a-long-random-token' \
  --header 'Content-Type: application/json' \
  --data '{"on":false}'
```

## API reference

All successful light resources have this shape:

```json
{
  "id": "kitchen-tablet",
  "name": "Kitchen tablet",
  "state": {
    "on": true,
    "brightness": 75,
    "color": "#00D9FF",
    "pattern": "solid",
    "speed": 35,
    "fadeMs": 0,
    "phaseOffset": 0,
    "patternStartedAt": 1760000000000
  },
  "revision": 2,
  "updatedAt": "2026-01-01T00:00:00.000Z"
}
```

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/healthz` | Container health check. |
| `GET` | `/` | Audience join page (when guest registration is enabled). |
| `GET` | `/admin` | Password-protected operator console. |
| `GET` | `/admin/*` | Operator-console views such as `/admin/setup`, `/admin/playback`, and `/admin/deck`. |
| `GET` | `/join` | Legacy join URL; permanently redirects to `/`. |
| `GET` | `/api/v1/info` | API version and supported capabilities. |
| `POST` | `/api/v1/` | Shared FreeShow trigger URL for cues, HITs, song timelines, and faders. Send the item's `triggerToken`; timelines accept `positionMs`, cues accept `fadeMs`, and faders accept `action`, `fadeMs`, or `master`. |
| `GET` | `/api/v1/lights` | List known logical lights. |
| `POST` | `/api/v1/lights` | Create a web display, WLED, DMX, or Art-Net fixture with the matching kind and connection/patch object. |
| `GET` | `/api/v1/dmx/status` | Check whether the uDMX adapter is connected and how many DMX fixtures are patched. |
| `GET` | `/api/v1/artnet/status` | Inspect Art-Net interfaces, configured fixtures, sent packets, and output errors. |
| `POST` | `/api/v1/artnet/discover` | Send ArtPoll discovery broadcasts on the selected interface. |
| `PATCH` | `/api/v1/lights/:lightId/artnet-patch` | Update an Art-Net fixture's IPv4 address, universe, profile, or start channel. |
| `GET` / `POST` | `/api/v1/dmx/profiles` | List built-in/custom profiles or create a custom profile. |
| `PATCH` / `DELETE` | `/api/v1/dmx/profiles/:profileId` | Update or delete a custom profile (profiles in use cannot be deleted). |
| `GET` | `/api/v1/lights/:id` | Get an existing light. Returns `404` when it has not been created. |
| `PATCH` | `/api/v1/lights/:id` | Update its name or state. Requires an existing light. |
| `POST` | `/api/v1/lights/:id/dimmer` | Increase/decrease its brightness by a percentage, toggle power, or turn it on/off while retaining the saved brightness. |
| `POST` | `/api/v1/lights/:id/wled/refresh` | Pull the current state from a WLED fixture. |
| `GET` | `/api/v1/lights/:id/wled/presets` | List the WLED preset IDs/names and the currently active preset. |
| `POST` | `/api/v1/lights/:id/wled/preset` | Apply `{ "presetId": 3 }` or clear it with `{ "presetId": null }` (returns the segment to Solid). |
| `POST` | `/api/v1/lights/batch` | Apply one output-state patch to all or selected lights. |
| `POST` | `/api/v1/lights/dimmer` | Apply the same relative dimmer action to all fixtures or selected `ids`. |
| `POST` | `/api/v1/lights/chase` | Create a phase-spaced chase across all or selected lights. |
| `GET` / `POST` | `/api/v1/fixture-groups` | List or save named groups of fixture IDs. |
| `PATCH` / `DELETE` | `/api/v1/fixture-groups/:groupId` | Rename/replace members or delete a saved fixture group. |
| `POST` | `/api/v1/fixture-groups/:groupId/go` | Apply an output patch to a saved group, such as `{ "state": { "on": false } }`. |
| `POST` | `/api/v1/fixture-groups/:groupId/dimmer` | Apply a relative dimmer or power action to every fixture in a saved group. |
| `GET` | `/api/v1/scenes` | List recorded console cues. |
| `POST` | `/api/v1/scenes` | Record a cue with a number, target fixtures, and output state. |
| `PATCH` | `/api/v1/scenes/:sceneId` | Update an existing cue; `stateMode: "merge"` preserves unmentioned output data, `"replace"` replaces its saved look, and `ids: []` removes all targets. |
| `POST` | `/api/v1/scenes/:sceneId/go` | Run a cue; optional `fadeMs` overrides its fades for this request. |
| `POST` | `/api/v1/scenes/:sceneId/release` | Release cue targets; optional `fadeMs` overrides its release fade for this request. |
| `POST` | `/api/v1/cue-stacks/:stackId/go` | Run the next cue in stack order; optional `fadeMs` override. |
| `POST` | `/api/v1/cue-stacks/:stackId/back` | Run the previous cue in stack order; optional `fadeMs` override. |
| `PATCH` | `/api/v1/cue-stacks/:stackId` | Rename a stack or set its dimmer `mixMode` (`ltp`/`htp`) and `master` (0–100). |
| `GET` | `/api/v1/playback/state` | Read the live cue and killed/live status for each stack, including the most recently triggered cue. |
| `GET` / `PUT` | `/api/v1/playback/faders` | Read or assign the 16-slot playback fader deck to cue stacks and HITs. |
| `POST` | `/api/v1/playback/faders/:faderId/control` | Operate a fader with `go`, `back`, `pause`, `resume`, `release`, `trigger`, or `intensity`. |
| `DELETE` | `/api/v1/scenes/:sceneId` | Delete a recorded cue. |
| `GET` / `POST` | `/api/v1/chases` | List saved chases or create one. |
| `POST` | `/api/v1/chases/:chaseId/control` | Control a saved chase: `go`, `pause`, `stop`, `reverse`, `next`, `previous`, `speed-up`, `slow-down`, `flash`, `release`, or `tap`. |
| `PATCH` / `DELETE` | `/api/v1/chases/:chaseId` | Update or delete a saved chase. |
| `GET` / `POST` | `/api/v1/hits` | List saved one-shot hits or create one. |
| `POST` | `/api/v1/hits/:hitId/trigger` | Trigger a saved hit; accepts its FreeShow `triggerToken` without a Bearer header. |
| `GET` / `POST` / `DELETE` | `/api/v1/hits/:hitId/trigger-token` | Show, generate, or revoke a HIT's FreeShow trigger key (portal sign-in required). |
| `PATCH` / `DELETE` | `/api/v1/hits/:hitId` | Update or delete a saved hit. |
| `GET` / `PUT` | `/api/v1/timecode/program` | Read or replace song timelines and their placements on the project timecode. |
| `GET` / `POST` / `DELETE` | `/api/v1/timecode/sequences/:sequenceId/trigger-token` | Manage a song timeline's FreeShow trigger key. |
| `GET` / `POST` | `/api/v1/timecode/sequences/:sequenceId/playback` | Read playback state or start/pause/resume/stop a timeline; `positionMs` seeks within the song. |
| `GET` | `/api/v1/timecode/recording/state` | Read the active realtime recorder and API events captured so far. |
| `POST` | `/api/v1/timecode/recording/start` | Arm recording for a saved sequence with `sequenceId`, `clockMode: "internal"` or `"ltc"`, and optional `startFrame`/`endFrame`. |
| `POST` | `/api/v1/timecode/recording/position` | Update an LTC recorder with `{ "frame": 125 }`, relative to the song timeline's zero. |
| `POST` | `/api/v1/timecode/recording/stop` | Stop recording and return the saved event IDs. |
| `POST` | `/api/v1/cue-stacks` | Create a cue stack. |
| `PATCH` / `DELETE` | `/api/v1/cue-stacks/:stackId` | Rename or delete a cue stack; deleting a nonempty stack preserves its cues in another stack. Main can be deleted, and its cues are kept in a separate “Main · preserved cues” stack. |
| `PUT` | `/api/v1/cue-stacks/order` | Reorder cue stacks. |
| `PUT` | `/api/v1/cue-stacks/:stackId/cues/order` | Reorder cues in a stack. |
| `GET` | `/api/v1/metrics` | Process, host, and WebGlow traffic snapshot. |
| `GET` | `/api/v1/history` | History count/storage summary; add `?includeEvents=true&offset=0` to fetch up to 200 newest-first entries per page. |
| `GET` / `PATCH` | `/api/v1/settings` | Read or update application URL, audience, fixture ordering, Art-Net network interface, and related settings. |
| `GET` / `PATCH` | `/api/v1/tunnel` | Read Cloudflare Tunnel status or update its saved token, hostname, and startup preference (token is never returned). |
| `POST` | `/api/v1/tunnel/start` | Start the configured `cloudflared` connector. |
| `POST` | `/api/v1/tunnel/stop` | Stop the running connector. |
| `GET` / `POST` | `/api/v1/media` | List or upload display media (multipart field `file`). |
| `DELETE` | `/api/v1/media/:assetId` | Remove a media asset and clear it from displays using it. |
| `GET` | `/media/:assetId` | Public, cacheable media stream used by display devices. |
| `GET` | `/api/v1/guest-registration` | Public registration availability check. |
| `POST` | `/api/v1/guest-registration` | Publicly register one unique browser light when guest access is enabled. |
| `GET` | `/api/v1/guest-registration/qr` | Authenticated SVG QR code for the join URL. |
| `GET` | `/api/v1/guests` | Authenticated guest counts, activity, and guest-specific resource usage. |
| `DELETE` | `/api/v1/lights/:id` | Remove a light and turn connected displays black. |
| `GET` | `/display/:id` | Full-screen browser renderer for that light. |
| `GET` | `/api/v1/ws?role=display&lightId=:id` | Display-only live state stream. |

### Program, update, and trigger cues over HTTP

Management endpoints require the portal session or configured Bearer token, except FreeShow trigger routes, which authenticate with item-specific `triggerToken` values. The examples use `localhost`; replace it with the WebGlow host when calling from another machine. In Program, Playback, Setup, or Fader Deck, right-click a fixture, saved group, cue, cue stack, chase, hit, song timeline, macro, or playback fader to open a copy-ready dialog with its endpoint and request body. The API & PWA settings page lists the current routes and payload options. Cue cards include direct GO, release, and their stack's GO/Back calls.

On fixture tiles, right-click also copies the currently selected programmer attributes (dimmer, colour, and/or effect) from that fixture into the programmer. Paste those active programmer attributes onto another fixture to merge only the selected attributes, preserving the rest of its look; choose **Overwrite fixture look** to replace every supported output attribute and clear unused palettes, layers, and media.

#### Bitfocus Companion

In Companion, add the **Generic → HTTP Requests** connection. Set its Authentication option to **None**—WebGlow uses Bearer tokens, not Basic or Digest. Generate/copy the token in WebGlow under **Settings → API & PWA**. In each Companion HTTP action, put this JSON in its **Header** field (replace the placeholder with that token):

```json
{"Authorization":"Bearer YOUR_WEBGLOW_API_TOKEN"}
```

For example, set the action method to `POST`, its Base URL to `http://<webglow-host>:1828/api/v1/`, its URI to `scenes/40/go`, and its body to `{}` with Content Type `application/json`. Use the matching `https://` address if WebGlow is configured for HTTPS. Do not put the token in the URL or in the Basic/Digest username/password fields. Companion's [Generic HTTP Requests documentation](https://bitfocus.io/connections/generic-http) describes the per-action JSON Header field.

Save a group once, using fixture IDs returned by `GET /api/v1/lights`:

```sh
curl --request POST http://localhost:1828/api/v1/fixture-groups \
  --header 'Authorization: Bearer replace-with-a-long-random-token' \
  --header 'Content-Type: application/json' \
  --data '{"name":"Stage wash","fixtureIds":["front-left","front-right"]}'
```

The response contains the group's generated `id`. Reuse it to turn the group on or off while retaining each fixture's colour, brightness, and effect. `fadeMs` is optional:

```sh
curl --request POST http://localhost:1828/api/v1/fixture-groups/group-a1b2c3d4/go \
  --header 'Authorization: Bearer replace-with-a-long-random-token' \
  --header 'Content-Type: application/json' \
  --data '{"state":{"on":false,"fadeMs":500}}'
```

### Dimmer and colour control

`brightness` is an absolute rendered level from 0–100. To nudge a fixture or group relative to its current level, use the dimmer action endpoint. `percent` defaults to 10 and is clamped at 0 and 100; `fadeMs` is optional. Turning a light off, on, or toggling it changes only `on`, so its original brightness, colour, and effect are retained.

```sh
# Raise one fixture by 10 percentage points with a 250 ms fade.
curl --request POST http://localhost:1828/api/v1/lights/kitchen-tablet/dimmer \
  --header 'Authorization: Bearer replace-with-a-long-random-token' \
  --header 'Content-Type: application/json' \
  --data '{"action":"increase","percent":10,"fadeMs":250}'

# Lower a saved group by 5 points, or toggle its power without changing its saved dimmer value.
curl --request POST http://localhost:1828/api/v1/fixture-groups/group-a1b2c3d4/dimmer \
  --header 'Authorization: Bearer replace-with-a-long-random-token' \
  --header 'Content-Type: application/json' \
  --data '{"action":"decrease","percent":5}'

curl --request POST http://localhost:1828/api/v1/fixture-groups/group-a1b2c3d4/dimmer \
  --header 'Authorization: Bearer replace-with-a-long-random-token' \
  --header 'Content-Type: application/json' \
  --data '{"action":"toggle"}'
```

Set a single fixture's colour with either a CSS hex value or an integer RGB triplet (each channel is 0–255). The same `color` field works in `/lights/batch`, group `/go`, cue state, chase, and hit definitions:

```sh
curl --request PATCH http://localhost:1828/api/v1/lights/kitchen-tablet \
  --header 'Authorization: Bearer replace-with-a-long-random-token' \
  --header 'Content-Type: application/json' \
  --data '{"color":[0,217,255]}'

# Hex is also supported.
curl --request PATCH http://localhost:1828/api/v1/lights/kitchen-tablet \
  --header 'Authorization: Bearer replace-with-a-long-random-token' \
  --header 'Content-Type: application/json' \
  --data '{"color":"#00D9FF"}'
```

The batch dimmer endpoint accepts an optional `ids` field (`"all"` when omitted, or an array of fixture IDs). For a saved group use `/api/v1/fixture-groups/:groupId/dimmer` instead.

Record a reusable cue. The same colour formats work in cue state; use `ids: "guests"` for all audience displays, including people who join later, or `ids: "all"` for configured fixtures and guests:

```sh
curl --request POST http://localhost:1828/api/v1/scenes \
  --header 'Authorization: Bearer replace-with-a-long-random-token' \
  --header 'Content-Type: application/json' \
  --data '{"id":"40","name":"Blue flash cue","ids":"guests","scaleEffect":true,"effectDirection":"forward","state":{"on":true,"brightness":100,"color":"#168BFF","pattern":"pulse","speed":80,"fadeMs":100}}'
```

For a one-shot **hit**, create it with `/api/v1/hits` and trigger it with `/api/v1/hits/:hitId/trigger`. Its `ids` can be `"fixtures"` (all physical fixtures, no phones), `"guests"` (all joined phones), `"all"` (both), or an explicit fixture-ID list. `guestTarget: "all"` or `guestTarget: {"section":"Left"}` can also add a scalable phone group alongside fixed fixture IDs. For example, `ids: ["frontlight-1"]` plus `guestTarget: {"section":"Left"}` targets that fixture and everyone currently or later assigned to Left. The HIT editor can snapshot the current programmer or a cue, including colour palettes, phone-screen media, and visual layers. Colour is opt-in in the editor; if no colour is selected, the saved hit contains no colour field and uses the target's current colour. A hit sweeps its programmed look in, holds for `durationMs` after the sweep completes, then restores the output that was active before the hit. `sweepInMs` and `sweepInDirection` control the incoming fixture spread; `sweepOutMs` and `sweepOutDirection` independently control how the previous output is restored. A spread is the time from the first fixture to the last. The per-fixture `state.fadeMs` is applied as each fixture restores, so it is separate from both sweep timings. A zero spread changes all fixtures together. Direction accepts `forward`, `reverse`, `front-to-back`, `back-to-front`, `diagonal-left`, `diagonal-right`, `center-out`, `edges-in`, or `random`. For a fixed mixed target list, put physical fixture IDs in `ids` and add a dynamic phone scope with `guestTarget`.

```sh
curl --request POST http://localhost:1828/api/v1/hits \
  --header 'Authorization: Bearer replace-with-a-long-random-token' \
  --header 'Content-Type: application/json' \
  --data '{"id":"phone-flash","name":"Phone flash","ids":[],"guestTarget":"all","durationMs":250,"sweepInMs":600,"sweepInDirection":"front-to-back","sweepOutMs":400,"sweepOutDirection":"back-to-front","retriggerPolicy":"restart","state":{"on":true,"brightness":100,"pattern":"solid","fadeMs":500}}'

curl --request POST http://localhost:1828/api/v1/hits/phone-flash/trigger \
  --header 'Authorization: Bearer replace-with-a-long-random-token'
```

Cue IDs are stable and can be numeric or URL-safe strings. Trigger a cue whenever needed with `POST /api/v1/scenes/40/go`; the response includes affected lights and their count. The same endpoint works from an HTTP controller, Companion button, or other show-control software. Pass an optional `fadeMs` in the request body to override the cue's saved fade for this run without changing its stored settings. It accepts `0`–`60000` milliseconds and overrides both the cue's default fade and its per-attribute fade times; programmed delays remain in effect.

```sh
curl --request POST http://localhost:1828/api/v1/scenes/40/go \
  --header 'Authorization: Bearer replace-with-a-long-random-token' \
  --header 'Content-Type: application/json' \
  --data '{"fadeMs":1500}'
```

Kill/release a cue's targeted fixtures with `POST /api/v1/scenes/40/release`. Pass an optional `fadeMs` in the request body to choose the fade for this release without changing the cue's saved setting; it accepts `0`–`60000` milliseconds. If omitted, release uses the cue's saved `fadeOutMs`, then its state `fadeMs`, or `0` if neither is set. Release fades the targets off, cancels pending delayed cue attributes and its follow-on, and leaves the cue as the current stack position so the next GO or Back continues from there.

```sh
curl --request POST http://localhost:1828/api/v1/scenes/40/release \
  --header 'Authorization: Bearer replace-with-a-long-random-token' \
  --header 'Content-Type: application/json' \
  --data '{"fadeMs":3000}'
```

Use `/api/v1/cue-stacks/:stackId/go` and `/api/v1/cue-stacks/:stackId/back` to reproduce the Program page's GO/Back controls over HTTP. They also accept an optional `fadeMs` body field, which overrides the target cue's fades for that step only. The active cue is tracked per stack while WebGlow is running; at either end the action stays on the first/last cue rather than wrapping. The response includes the cue that ran, its position, and the resulting light state.

Saved chases and hits can also be triggered externally. A saved chase runs with `POST /api/v1/chases/:chaseId/control` and JSON `{"action":"go"}`; step it with `next`/`previous` or stop/release it using the other documented actions. Trigger a saved one-shot with `POST /api/v1/hits/:hitId/trigger`. For a quick, unsaved phase-spaced chase, `POST /api/v1/lights/chase` accepts `ids`, `speed`, optional `fadeMs`, `color`, `on`, and `direction`.

### Realtime API timeline recording

Select a song sequence in **Playback**. Click **Start song recording** to record against WebGlow's internal song clock, or arm LTC and enable **Record lighting triggers and programmer changes** while the signal is locked. While armed, authenticated external API requests are added to the selected timeline: cue GO/Back, saved chase GO, hits, macros, direct dimmer/light changes, group actions, and output snapshots. The recording remains in the sequence when stopped, so it can run standalone or be placed on the project timeline for LTC playback.

To start/stop from a controller instead of the UI:

```sh
curl --request POST http://localhost:1828/api/v1/timecode/recording/start \
  --header 'Authorization: Bearer replace-with-a-long-random-token' \
  --header 'Content-Type: application/json' \
  --data '{"sequenceId":"my-song","clockMode":"internal","startFrame":0}'

curl --request POST http://localhost:1828/api/v1/hits/phone-flash/trigger \
  --header 'Authorization: Bearer replace-with-a-long-random-token'

curl --request POST http://localhost:1828/api/v1/timecode/recording/stop \
  --header 'Authorization: Bearer replace-with-a-long-random-token'
```

For API-controlled LTC capture, start with `clockMode: "ltc"` and send `POST /api/v1/timecode/recording/position` with the current frame offset from the song's zero. WebGlow's Playback page sends these position updates automatically when LTC is locked. `GET /api/v1/timecode/recording/state` reports the current position and captured event IDs. `PUT /api/v1/timecode/program` preserves API-recorded events if a browser save overlaps the recording.

```sh
curl --request POST http://localhost:1828/api/v1/cue-stacks/main/go \
  --header 'Authorization: Bearer replace-with-a-long-random-token'

curl --request POST http://localhost:1828/api/v1/cue-stacks/main/back \
  --header 'Authorization: Bearer replace-with-a-long-random-token'

curl --request POST http://localhost:1828/api/v1/chases/blue-chase/control \
  --header 'Authorization: Bearer replace-with-a-long-random-token' \
  --header 'Content-Type: application/json' \
  --data '{"action":"go"}'

curl --request POST http://localhost:1828/api/v1/hits/white-flash/trigger \
  --header 'Authorization: Bearer replace-with-a-long-random-token'
```

Edit a cue's **Fade (s)** field directly in the cue list; changes save automatically as `state.fadeMs` in milliseconds. GO uses the fade on the cue being entered. Advanced per-attribute timings override this default. Fades are applied to browser displays and WLED fixtures, and interpolated for uDMX and Art-Net output.

For FreeShow's HTTP Emitter, right-click a cue, HIT, song timeline, or playback fader and choose **FreeShow trigger key…** to generate or copy its item-specific key. Use the same shared `/api/v1/` URL shown in each dialog with `POST`; add a JSON message named `triggerToken` and change only its value for each item. Timeline triggers also accept `positionMs` (e.g. `42000` starts at 42 seconds); cue keys may include `fadeMs`, and fader keys may include an `action` and optional `master`. HITs use their saved hold, sweep, and fade-out timings. WebGlow uses the key to select and authorize the item, so you do not need an HTTP Authorization header. Keys are stored in WebGlow's owner-only settings file and can trigger only their own item; rotate or revoke them from the same dialog.

Update an existing cue with `PATCH`. Omitted fields keep their saved values:

```sh
curl --request PATCH http://localhost:1828/api/v1/scenes/40 \
  --header 'Authorization: Bearer replace-with-a-long-random-token' \
  --header 'Content-Type: application/json' \
  --data '{"name":"Hit · blue and white","state":{"color":"#FFFFFF","brightness":90,"fadeMs":0}}'
```

Cue updates merge state by default; include `"stateMode":"replace"` to replace the stored output look. In Program, **Load** puts a cue into the programmer without changing live output; choose **Update** to pick **Merge selected attributes**, **Overwrite saved look**, or **Remove selected fixtures**. Remove changes only the cue's target list; when removing a fixture from a dynamic target, WebGlow snapshots the current roster so future joins are not included automatically. A running guest-targeted cue with `scaleEffect: true` is reapplied with new phase spacing as audience displays join or leave.

Place a reusable hit several times in a song by adding multiple timeline events that reference the same cue ID. `frame` is an integer frame count at the selected rate; this example repeats Cue 40 at 5 and 10 seconds at 25 fps:

```sh
curl --request PUT http://localhost:1828/api/v1/timecode/program \
  --header 'Authorization: Bearer replace-with-a-long-random-token' \
  --header 'Content-Type: application/json' \
  --data '{"frameRate":"25","sequences":[{"id":"opening","name":"Opening","events":[{"id":"hit-one","frame":125,"cueId":"40"},{"id":"hit-two","frame":250,"cueId":"40"}]}],"segments":[]}'
```

`PUT /api/v1/timecode/program` replaces the full timecode program, so include all existing sequences and show placements when updating it. Once saved, arm LTC or use **Play test** in WebGlow to run the timeline.

For direct batch output, `POST /api/v1/lights/batch` accepts `{ "ids": "all" | ["id"], "state": { ...patch } }`. `POST /api/v1/lights/chase` accepts `ids`, `speed`, `fadeMs`, optional `color`, and optional `on`; it assigns evenly spaced phase offsets. A cue target may be `"all"`, `"guests"`, or an explicit fixture-ID array. Set `scaleEffect: true` on dynamic `all` or `guests` cues to recalculate phase offsets when the cue runs and as the applicable fixture roster changes.

WLED fixtures accept the same output patches as displays. WebGlow translates brightness from 0–100 to WLED's 0–255 range, fade time to WLED transition units, colour to the configured segment, and semantic patterns to effect IDs discovered from that fixture. Multi-colour chase sends up to three active RGB colour slots to WLED's Tri Chase, with four adjacent pixels grouped per colour; Sparkle uses WLED's transient Sparkle effect and the same pixel grouping. If an installed WLED build does not expose an equivalent effect, WebGlow still applies power, brightness, colour, speed, and fade without changing its active effect.

The browser portal is protected by its own username/password session. Management API routes accept that session or `Authorization: Bearer <token>` when a token is configured. Manage the token in **Settings → API & PWA**; secret reveal and changes require a portal session, and a Settings-managed token overrides `WEBGLOW_API_TOKEN`. Read/display routes remain unauthenticated so a device can open its display URL without putting a controller credential in the URL. Run WebGlow on a trusted network or place it behind an authenticated reverse proxy when that is not acceptable.

`PATCH` accepts any combination of the following fields:

| Field | Value |
| --- | --- |
| `name` | String containing 1–80 characters. |
| `on` | Boolean. `false` renders black but retains settings. |
| `brightness` | Number from `0` to `100`; rendered brightness, not physical device brightness. |
| `color` | Three- or six-digit CSS hex colour (for example `#0AB` or `#00AABB`) or an integer RGB array `[red, green, blue]` with channels from 0 to 255. |
| `pattern` | `solid`, `breathe`, `pulse`, `strobe`, `rainbow`, `chase`, `twinkle`, `ramp-up`, `ramp-down`, `multi-chase`, or `color-chase`. `color-chase` cycles a colour palette without dimmer modulation; `multi-chase` adds a travelling dimmer. |
| `colors` | Optional array of 2–8 hex colours used by `color-chase` or `multi-chase`. |
| `colorStepMs` | Time in milliseconds per palette colour, from 100 to 60000. |
| `colorTransitions` | Optional per-colour transition list (`snap`, `fade`, `ramp-up`, or `ramp-down`). |
| `layers` | Up to eight display overlays. `bar-sweep` supports `direction`: `top-to-bottom`, `bottom-to-top`, `left-to-right`, or `right-to-left`. |
| `speed` | Number from `0` to `100`. It changes animation speed. |
| `fadeMs` | Number from `0` to `60000`. Display transition duration in milliseconds. |
| `phaseOffset` | Number from `0` to `1` used to space a multi-light effect. |
| `expectedRevision` | Optional current revision for optimistic concurrency; a stale value returns `409`. |

The API rejects unknown fields and returns errors as:

```json
{
  "error": {
    "code": "invalid_request",
    "message": "brightness must be a number from 0 to 100."
  }
}
```

### Live display protocol

The browser renderer connects to the WebSocket endpoint after loading its initial REST state. It receives a complete resource, rather than animation frames, in either message form:

```json
{ "type": "state.snapshot", "light": { "…": "light resource" } }
{ "type": "state.changed", "light": { "…": "light resource" } }
```

It reconnects automatically and falls back to a five-second REST refresh if a WebSocket connection is unavailable. Patterns and visual layers are rendered locally, keeping multiple devices in sync without streaming animation frames. `color-chase` advances through each fixture's palette at a fixed dimmer level; `multi-chase` combines the palette with the existing moving-dimmer chase. For WLED, WebGlow uses the JSON API's three segment colour slots, effect intensity, and LED grouping controls ([WLED JSON API](https://kno.wled.ge/interfaces/json-api/), [WLED effects](https://kno.wled.ge/features/effects/)).

For photosensitivity safety, WebGlow constrains the browser strobe renderer to roughly 0.5–3 Hz.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `1828` | HTTP and portal port. |
| `HOST` | `0.0.0.0` | Bind address. |
| `DATA_DIR` | `./data` locally, `/data` in Docker | Directory containing persisted lights, settings, cues, timecode, media, and `dmx-profiles.json`. |
| `WEBGLOW_API_TOKEN` | unset | Optional fallback Bearer token for external automation such as Home Assistant. A token saved in Settings takes precedence. It does not log into the browser portal. |
| `WEBGLOW_PASSWORD_RESET_TOKEN` | unset | Optional fallback recovery key for the sign-in screen's Forgot password? flow. A recovery key saved in Settings takes precedence. |
| `WEBGLOW_CORS_ORIGIN` | `*` | Allowed CORS origin for REST controllers. Set a specific origin when a browser-based controller needs one. |

## Local development

Requires Node.js 22.18 or newer.

```sh
npm install
npm test
npm run build
WEBGLOW_API_TOKEN='development-token' npm start
```

`npm test` compiles the service and runs API integration tests covering creation, state updates, validation, display delivery, revisions, and controller authentication.

## Home Assistant direction

The REST resource maps directly to a Home Assistant `LightEntity`: `brightness` maps from `0–100` to HA's `0–255`, `color` to RGB, and `pattern` to an effect. A subsequent HACS custom integration can use `GET /api/v1/lights` for discovery and `PATCH /api/v1/lights/:id` for commands. A Home Assistant add-on (the container package) is a separate deliverable from that HACS integration; this Docker image is intentionally ready to be wrapped by either one.
