import AppKit
import WebKit

typealias JSON = [String: Any]

final class PipApp: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    var window: NSWindow!
    var web: WKWebView!
    var origin: URL?
    var connecting = false
    private var downloads: [ObjectIdentifier: (temporary: URL, destination: URL)] = [:]
    var chooseDestination: (String, NSWindow, @escaping (URL?) -> Void) -> Void = PipApp.savePanel
    let status = NSTextField(wrappingLabelWithString: "")
    var statusItem: NSStatusItem!
    func action(_ title: String, _ selector: Selector, key: String = "") -> NSMenuItem {
        let item = NSMenuItem(title: title, action: selector, keyEquivalent: key)
        item.target = self
        return item
    }
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        let menu = NSMenu()
        let appMenu = NSMenu(title: "Pip")
        appMenu.addItem(action("打开工作台", #selector(showWindow), key: "1"))
        appMenu.addItem(action("连接设置…", #selector(settings), key: ","))
        appMenu.addItem(action("远程设备…", #selector(devices)))
        appMenu.addItem(action("重新连接工作台", #selector(connect), key: "r"))
        appMenu.addItem(action("停止后台服务…", #selector(stopBackend)))
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 Pip", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        menu.addItem(withTitle: "Pip", action: nil, keyEquivalent: "").submenu = appMenu
        let edit = NSMenu(title: "编辑")
        for (title, selector, key) in [("撤销","undo:","z"), ("剪切","cut:","x"), ("复制","copy:","c"), ("粘贴","paste:","v"), ("全选","selectAll:","a")] {
            edit.addItem(withTitle: title, action: NSSelectorFromString(selector), keyEquivalent: key)
        }
        menu.addItem(withTitle: "编辑", action: nil, keyEquivalent: "").submenu = edit
        NSApp.mainMenu = menu
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem.button?.title = "Pip"
        statusItem.menu = appMenu.copy() as? NSMenu
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1160, height: 780),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.minSize = NSSize(width: 680, height: 480)
        window.title = "Pip"
        window.isReleasedWhenClosed = false
        window.center()
        window.setFrameAutosaveName("PipWorkbench")
        let container = NSView()
        web = WKWebView(frame: .zero)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.allowsBackForwardNavigationGestures = true
        for view in [web!, status] as [NSView] {
            view.translatesAutoresizingMaskIntoConstraints = false
            container.addSubview(view)
        }
        status.alignment = .center
        status.isSelectable = true
        status.textColor = .secondaryLabelColor
        NSLayoutConstraint.activate([
            web.leadingAnchor.constraint(equalTo: container.leadingAnchor), web.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            web.topAnchor.constraint(equalTo: container.topAnchor), web.bottomAnchor.constraint(equalTo: container.bottomAnchor),
            status.centerXAnchor.constraint(equalTo: container.centerXAnchor), status.centerYAnchor.constraint(equalTo: container.centerYAnchor),
            status.widthAnchor.constraint(lessThanOrEqualTo: container.widthAnchor, multiplier: 0.75)
        ])
        window.contentView = container
        showWindow()
        connect()
    }
    @objc func showWindow() {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showWindow()
        return true
    }
    // Helpers communicate only over private process pipes. No native bridge is injected into web content.
    func host(_ args: [String], completion: @escaping (JSON) -> Void) {
        DispatchQueue.global(qos: .userInitiated).async {
            let process = Process()
            var env = ProcessInfo.processInfo.environment
            let home = FileManager.default.homeDirectoryForCurrentUser
            env["PIP_RUNTIME_DIR"] = env["PIP_RUNTIME_DIR"] ?? home.appendingPathComponent("Library/Application Support/Pip/runtime").path
            let service = Bundle.main.resourceURL!.appendingPathComponent("service")
            let bundledNode = service.appendingPathComponent("runtime/node")
            let cliPaths = ["/Applications/Codex.app/Contents/Resources", "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin",
                            home.appendingPathComponent("Applications/Codex.app/Contents/Resources").path,
                            home.appendingPathComponent("Applications/ChatGPT.app/Contents/Resources/codex-cli/bin").path]
            env["PATH"] = ([bundledNode.deletingLastPathComponent().path, env["PATH"] ?? "", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"] + cliPaths).filter { !$0.isEmpty }.joined(separator: ":")
            process.environment = env
            process.executableURL = bundledNode
            let helper = Bundle.main.resourceURL!.appendingPathComponent("service/desktop/macos/host.mjs")
            process.arguments = [helper.path] + args
            let output = Pipe(), errors = Pipe()
            process.standardOutput = output
            process.standardError = errors
            do {
                try process.run()
                let data = output.fileHandleForReading.readDataToEndOfFile()
                let reason = errors.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                guard process.terminationStatus == 0, let json = try JSONSerialization.jsonObject(with: data) as? JSON else {
                    let message = String(data: reason, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    throw NSError(domain: "Pip", code: 1, userInfo: [NSLocalizedDescriptionKey: message.isEmpty ? "后台服务响应无效。" : message])
                }
                DispatchQueue.main.async { completion(json) }
            } catch {
                DispatchQueue.main.async {
                    if args.first == "open" { self.connecting = false; self.status.stringValue = "工作台尚未连接。\n请在 Pip 菜单中检查连接设置并重试。" }
                    self.message("无法完成操作", error.localizedDescription)
                }
            }
        }
    }
    func message(_ title: String, _ info: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = info
        alert.addButton(withTitle: "好")
        alert.runModal()
    }
    @objc func connect() {
        guard !connecting else { return }
        connecting = true
        status.isHidden = false
        status.stringValue = "正在连接 Pip 工作台…"
        host(["open"]) { state in
            self.connecting = false
            guard let path = state["url"] as? String, let url = URL(string: path), let cookie = state["cookie"] as? String,
                  let session = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": cookie], for: url).first else {
                self.message("无法打开工作台", "本机会话数据无效。"); return
            }
            self.origin = url
            self.web.configuration.websiteDataStore.httpCookieStore.setCookie(session) {
                self.web.load(URLRequest(url: url))
            }
        }
    }
    @objc func stopBackend() {
        let alert = NSAlert()
        alert.messageText = "停止 Pip 后台服务？"
        alert.informativeText = "正在运行的任务可能中断。服务停止期间无法远程访问或执行定时工作。"
        alert.addButton(withTitle: "取消")
        alert.addButton(withTitle: "停止服务")
        if alert.runModal() == .alertSecondButtonReturn {
            host(["shutdown"]) { _ in self.web.stopLoading(); self.origin = nil
                self.web.isHidden = true; self.status.isHidden = false; self.status.stringValue = "后台服务已停止。选择「Pip → 重新连接工作台」可启动。" }
        }
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        web.isHidden = false
        status.isHidden = true
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code == NSURLErrorCancelled { return }
        status.isHidden = false
        status.stringValue = "工作台连接失败。请从 Pip 菜单重新连接。"
    }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        let local = url.scheme == origin?.scheme && url.host == origin?.host && url.port == origin?.port
        if action.shouldPerformDownload && local {
            decisionHandler(.download)
        } else if action.targetFrame == nil && local {
            web.load(action.request); decisionHandler(.cancel)
        } else if local {
            decisionHandler(.allow)
        } else {
            if action.navigationType == .linkActivated && ["https", "http"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
            decisionHandler(.cancel)
        }
    }
    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard let url = response.response.url, url.scheme == origin?.scheme,
              url.host == origin?.host, url.port == origin?.port else { decisionHandler(.cancel); return }
        let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        decisionHandler(!response.canShowMIMEType || disposition.lowercased().hasPrefix("attachment") ? .download : .allow)
    }
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping (URL?) -> Void) {
        chooseDestination((suggestedFilename as NSString).lastPathComponent, window) { destination in
            guard let destination = destination else { completionHandler(nil); return }
            // WebKit requires a new destination. Preserve an existing file until every byte is on disk.
            let temporary = destination.deletingLastPathComponent().appendingPathComponent(".pip-" + UUID().uuidString + ".download")
            self.downloads[ObjectIdentifier(download)] = (temporary, destination)
            completionHandler(temporary)
        }
    }
    static func savePanel(_ filename: String, _ window: NSWindow, _ completion: @escaping (URL?) -> Void) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = filename
        panel.canCreateDirectories = true
        panel.beginSheetModal(for: window) { completion($0 == .OK ? panel.url : nil) }
    }
    func downloadDidFinish(_ download: WKDownload) {
        guard let target = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        let manager = FileManager.default
        do {
            if manager.fileExists(atPath: target.destination.path) {
                _ = try manager.replaceItemAt(target.destination, withItemAt: target.temporary)
            } else {
                try manager.moveItem(at: target.temporary, to: target.destination)
            }
        } catch {
            try? manager.removeItem(at: target.temporary)
            message("保存失败", error.localizedDescription)
        }
    }
    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if let target = downloads.removeValue(forKey: ObjectIdentifier(download)) {
            try? FileManager.default.removeItem(at: target.temporary)
        }
        if (error as NSError).code != NSURLErrorCancelled { message("下载失败", error.localizedDescription) }
    }
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { completionHandler($0 == .OK ? panel.urls : nil) }
    }
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "确认"); alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
    }
}
