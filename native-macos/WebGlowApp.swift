import AVFoundation
import AppKit
import Combine
import Darwin
import Foundation
import SwiftUI
import WebKit

@MainActor
final class WebGlowService: ObservableObject {
    static let shared = WebGlowService()

    @Published private(set) var portalURL: URL?
    @Published private(set) var isStarting = true
    @Published private(set) var errorMessage: String?

    private var process: Process?
    private var outputHandle: FileHandle?
    private var expectedPort = 1828
    private var launchAttempted = false

    private init() {}

    func start() {
        guard process?.isRunning != true, !launchAttempted else { return }
        launchAttempted = true
        isStarting = true
        errorMessage = nil
        portalURL = nil

        guard let resources = Bundle.main.resourceURL else {
            fail("The WebGlow application resources could not be found.")
            return
        }
        let appDirectory = resources.appendingPathComponent("app", isDirectory: true)
        let architecture = currentArchitecture()
        let node = resources.appendingPathComponent("runtime/node-\(architecture)")
        let entryPoint = appDirectory.appendingPathComponent("dist/index.js")
        guard FileManager.default.isExecutableFile(atPath: node.path),
              FileManager.default.fileExists(atPath: entryPoint.path) else {
            fail("The bundled WebGlow service or Node.js runtime is missing. Reinstall the application.")
            return
        }

        let dataDirectory = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/WebGlow", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: dataDirectory, withIntermediateDirectories: true)
        } catch {
            fail("WebGlow could not create its data folder: \(error.localizedDescription)")
            return
        }

        let savedSettings = readSettings(at: dataDirectory.appendingPathComponent("settings.json"))
        var environment = ProcessInfo.processInfo.environment
        let httpPort = integer(environment["PORT"]) ?? integer(savedSettings["networkPort"]) ?? 1828
        let httpsPort = integer(environment["WEBGLOW_HTTPS_PORT"]) ?? integer(savedSettings["httpsPort"]) ?? 18443
        let httpsEnabled = environment["WEBGLOW_HTTPS_ENABLED"].map { !["false", "0", "no", "off"].contains($0.lowercased()) } ?? true
        let publicPort = integer(environment["WEBGLOW_HTTPS_PUBLIC_PORT"])
            ?? integer(environment["WEBGLOW_HTTPS_HOST_PORT"])
            ?? httpsPort
        expectedPort = httpPort

        environment["DATA_DIR"] = dataDirectory.path
        environment["WEBGLOW_DESKTOP_NATIVE"] = "1"
        environment["WEBGLOW_HTTPS_ENABLED"] = environment["WEBGLOW_HTTPS_ENABLED"] ?? "true"
        environment["WEBGLOW_HTTPS_PORT"] = String(httpsPort)
        environment["WEBGLOW_HTTPS_PUBLIC_PORT"] = environment["WEBGLOW_HTTPS_PUBLIC_PORT"] ?? String(publicPort)
        environment["WEBGLOW_CLOUDFLARED_BIN"] = resources.appendingPathComponent("bin/cloudflared-\(architecture)").path
        if environment["WEBGLOW_PUBLIC_URL"] == nil {
            let lanAddress = Self.currentLanAddress() ?? "127.0.0.1"
            let scheme = httpsEnabled ? "https" : "http"
            let port = httpsEnabled ? publicPort : httpPort
            environment["WEBGLOW_PUBLIC_URL"] = "\(scheme)://\(lanAddress):\(port)"
        }

        let logURL = dataDirectory.appendingPathComponent("webglow.log")
        FileManager.default.createFile(atPath: logURL.path, contents: nil)
        do {
            let handle = try FileHandle(forWritingTo: logURL)
            try handle.seekToEnd()
            outputHandle = handle

            let serviceProcess = Process()
            serviceProcess.executableURL = node
            serviceProcess.arguments = ["--enable-source-maps", entryPoint.path]
            serviceProcess.currentDirectoryURL = appDirectory
            serviceProcess.environment = environment
            serviceProcess.standardOutput = handle
            serviceProcess.standardError = handle
            serviceProcess.terminationHandler = { [weak self] child in
                Task { @MainActor in self?.serviceDidTerminate(child) }
            }
            try serviceProcess.run()
            process = serviceProcess
            Task { await waitUntilReady(serviceProcess) }
        } catch {
            outputHandle?.closeFile()
            outputHandle = nil
            fail("WebGlow could not start its local service: \(error.localizedDescription)")
        }
    }

    func openInBrowser() {
        guard let portalURL else { return }
        NSWorkspace.shared.open(portalURL)
    }

    func shutdown() {
        guard let child = process, child.isRunning else { return }
        child.terminate()
        let deadline = Date().addingTimeInterval(4)
        while child.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.05) }
        if child.isRunning { kill(child.processIdentifier, SIGKILL) }
        process = nil
        outputHandle?.closeFile()
        outputHandle = nil
    }

    private func waitUntilReady(_ child: Process) async {
        guard let healthURL = URL(string: "http://127.0.0.1:\(expectedPort)/healthz") else { return }
        for _ in 0..<300 {
            guard child.isRunning else { return }
            do {
                let (_, response) = try await URLSession.shared.data(from: healthURL)
                if (response as? HTTPURLResponse)?.statusCode == 200 {
                    portalURL = URL(string: "http://127.0.0.1:\(expectedPort)/admin")
                    isStarting = false
                    return
                }
            } catch {
                // The service is still opening its local listeners.
            }
            try? await Task.sleep(nanoseconds: 200_000_000)
        }
        if child.isRunning {
            shutdown()
            fail("WebGlow did not become ready. Check ports \(expectedPort) and the log at ~/Library/Application Support/WebGlow/webglow.log.")
        }
    }

    private func serviceDidTerminate(_ child: Process) {
        if process === child { process = nil }
        outputHandle?.closeFile()
        outputHandle = nil
        guard child.terminationStatus != 0 else { return }
        launchAttempted = false
        portalURL = nil
        isStarting = false
        errorMessage = "The WebGlow service stopped with exit code \(child.terminationStatus). Check ~/Library/Application Support/WebGlow/webglow.log."
    }

    private func fail(_ message: String) {
        launchAttempted = false
        isStarting = false
        errorMessage = message
    }

    private func readSettings(at url: URL) -> [String: Any] {
        guard let data = try? Data(contentsOf: url),
              let settings = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
        return settings
    }

    private func integer(_ value: Any?) -> Int? {
        if let number = value as? NSNumber, number.intValue > 0, number.intValue <= 65535 { return number.intValue }
        if let string = value as? String, let number = Int(string), (1...65535).contains(number) { return number }
        return nil
    }

    private func currentArchitecture() -> String {
        var system = utsname()
        uname(&system)
        let machine = withUnsafePointer(to: &system.machine) {
            $0.withMemoryRebound(to: CChar.self, capacity: 1) { String(cString: $0) }
        }
        return machine == "arm64" ? "arm64" : "x64"
    }

    private static func currentLanAddress() -> String? {
        var interfaceList: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&interfaceList) == 0, let first = interfaceList else { return nil }
        defer { freeifaddrs(interfaceList) }
        var addresses: [(String, String)] = []
        var current: UnsafeMutablePointer<ifaddrs>? = first
        while let interface = current?.pointee {
            if let address = interface.ifa_addr, address.pointee.sa_family == UInt8(AF_INET) {
                var ipv4 = address.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr }
                var buffer = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
                if inet_ntop(AF_INET, &ipv4, &buffer, socklen_t(INET_ADDRSTRLEN)) != nil {
                    let value = String(cString: buffer)
                    let name = String(cString: interface.ifa_name)
                    if value != "127.0.0.1" && !value.hasPrefix("169.254.") { addresses.append((name, value)) }
                }
            }
            current = interface.ifa_next
        }
        return addresses.first(where: { $0.0 == "en0" })?.1 ?? addresses.first?.1
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        WebGlowService.shared.start()
    }

    func applicationWillTerminate(_ notification: Notification) {
        WebGlowService.shared.shutdown()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if !hasVisibleWindows { sender.windows.first?.makeKeyAndOrderFront(nil) }
        sender.activate(ignoringOtherApps: true)
        return true
    }
}

@main
struct WebGlowMacApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var service = WebGlowService.shared
    @State private var reloadToken = UUID()

    var body: some Scene {
        WindowGroup("WebGlow") {
            Group {
                if let portalURL = service.portalURL {
                    WebGlowWebView(url: portalURL, reloadToken: reloadToken)
                } else if let error = service.errorMessage {
                    VStack(spacing: 16) {
                        Image(systemName: "network.slash").font(.system(size: 42)).foregroundStyle(.secondary)
                        Text("WebGlow could not start").font(.title2).bold()
                        Text(error).multilineTextAlignment(.center).foregroundStyle(.secondary).textSelection(.enabled)
                        HStack {
                            Button("Try Again") { service.start() }.keyboardShortcut(.defaultAction)
                            Button("Open Log Folder") {
                                NSWorkspace.shared.open(FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/WebGlow", isDirectory: true))
                            }
                        }
                    }
                    .padding(36)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    VStack(spacing: 14) {
                        ProgressView()
                        Text("Starting WebGlow…").foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .frame(minWidth: 760, minHeight: 560)
            .background(Color(red: 16 / 255, green: 26 / 255, blue: 35 / 255))
        }
        .commands {
            CommandGroup(replacing: .newItem) {}
            CommandGroup(after: .toolbar) {
                Button("Reload WebGlow") { reloadToken = UUID() }
                    .keyboardShortcut("r", modifiers: .command)
                Button("Open in Browser") { service.openInBrowser() }
                    .keyboardShortcut("o", modifiers: [.command, .option])
                Divider()
            }
        }
    }
}

struct WebGlowWebView: NSViewRepresentable {
    let url: URL
    let reloadToken: UUID

    func makeCoordinator() -> WebGlowWebViewCoordinator { WebGlowWebViewCoordinator() }

    func makeNSView(context: Context) -> WKWebView {
        let contentController = WKUserContentController()
        contentController.add(context.coordinator, name: "webglowDesktop")
        let bridge = """
        (() => {
          let sequence = 0;
          const pending = new Map();
          window.__webglowDesktopResolve = (id, value) => {
            const resolve = pending.get(id);
            if (resolve) { pending.delete(id); resolve(value); }
          };
          const request = (action, value) => new Promise(resolve => {
            const id = ++sequence;
            pending.set(id, resolve);
            window.webkit.messageHandlers.webglowDesktop.postMessage({ id, action, value });
          });
          window.webglowDesktop = Object.freeze({
            requestMicrophoneAccess: () => request('requestMicrophoneAccess'),
            getMicrophoneAccessStatus: () => request('getMicrophoneAccessStatus'),
            writeClipboardText: text => request('writeClipboardText', String(text))
          });
        })();
        """
        contentController.addUserScript(WKUserScript(source: bridge, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let configuration = WKWebViewConfiguration()
        configuration.userContentController = contentController
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        context.coordinator.webView = webView
        context.coordinator.load(url)
        return webView
    }

    func updateNSView(_ webView: WKWebView, context: Context) {
        context.coordinator.currentURL = url
        if context.coordinator.loadedURL != url || context.coordinator.lastReloadToken != reloadToken {
            context.coordinator.lastReloadToken = reloadToken
            context.coordinator.load(url)
        }
    }
}

@MainActor
final class WebGlowWebViewCoordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKDownloadDelegate {
    weak var webView: WKWebView?
    var currentURL: URL?
    var loadedURL: URL?
    var lastReloadToken = UUID()

    func load(_ url: URL) {
        currentURL = url
        loadedURL = url
        webView?.load(URLRequest(url: url))
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let requestID = body["id"] as? Int,
              let action = body["action"] as? String,
              let frameURL = message.frameInfo.request.url,
              isLocal(frameURL) else { return }
        switch action {
        case "getMicrophoneAccessStatus":
            resolve(requestID, microphoneStatus)
        case "requestMicrophoneAccess":
            let status = AVCaptureDevice.authorizationStatus(for: .audio)
            if status == .notDetermined {
                AVCaptureDevice.requestAccess(for: .audio) { [weak self] _ in
                    DispatchQueue.main.async { self?.resolve(requestID, self?.microphoneStatus ?? "denied") }
                }
            } else {
                resolve(requestID, status == .authorized)
            }
        case "writeClipboardText":
            guard let text = body["value"] as? String else { resolve(requestID, false); return }
            NSPasteboard.general.clearContents()
            resolve(requestID, NSPasteboard.general.setString(text, forType: .string))
        default:
            resolve(requestID, false)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let target = action.request.url else { decisionHandler(.allow); return }
        if action.shouldPerformDownload { decisionHandler(.download); return }
        if isLocal(target) || ["blob", "data", "about"].contains(target.scheme?.lowercased() ?? "") {
            decisionHandler(.allow)
        } else {
            NSWorkspace.shared.open(target)
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let contentDisposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")?.lowercased() ?? ""
        decisionHandler(contentDisposition.contains("attachment") || !response.canShowMIMEType ? .download : .allow)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url { NSWorkspace.shared.open(url) }
        return nil
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.begin { response in completionHandler(response == .OK ? panel.urls : nil) }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.beginSheetModal(for: webView.window!) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: webView.window!) { response in completionHandler(response == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let alert = NSAlert()
        alert.messageText = prompt
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        let input = NSTextField(string: defaultText ?? "")
        input.frame = NSRect(x: 0, y: 0, width: 300, height: 24)
        alert.accessoryView = input
        alert.beginSheetModal(for: webView.window!) { response in completionHandler(response == .alertFirstButtonReturn ? input.stringValue : nil) }
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        guard (origin.host == "127.0.0.1" || origin.host == "localhost"),
              origin.port == currentURL?.port,
              type == .microphone else { decisionHandler(.deny); return }
        let status = AVCaptureDevice.authorizationStatus(for: .audio)
        if status == .authorized {
            decisionHandler(.grant)
        } else if status == .notDetermined {
            AVCaptureDevice.requestAccess(for: .audio) { granted in
                DispatchQueue.main.async { decisionHandler(granted ? .grant : .deny) }
            }
        } else {
            decisionHandler(.deny)
        }
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = suggestedFilename
        panel.canCreateDirectories = true
        panel.begin { response in completionHandler(response == .OK ? panel.url : nil) }
    }

    private var microphoneStatus: String {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: return "granted"
        case .denied, .restricted: return "denied"
        case .notDetermined: return "not-determined"
        @unknown default: return "denied"
        }
    }

    private func isLocal(_ url: URL) -> Bool {
        guard let expected = currentURL,
              url.scheme == "http",
              url.host == "127.0.0.1" || url.host == "localhost" else { return false }
        return url.port == expected.port
    }

    private func resolve(_ id: Int, _ value: Any) {
        guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed]),
              let json = String(data: data, encoding: .utf8) else { return }
        webView?.evaluateJavaScript("window.__webglowDesktopResolve && window.__webglowDesktopResolve(\(id), \(json));")
    }
}
