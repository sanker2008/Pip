import AppKit
import WebKit

typealias JSON = [String: Any]

private enum MacLanguage {
    static var english: Bool { UserDefaults.standard.string(forKey: "PipInterfaceLanguage") == "en" }
    static let catalog: [String: String] = {
        guard let file = Bundle.main.resourceURL?.appendingPathComponent("service/web/en.json"),
              let data = try? Data(contentsOf: file),
              let entries = try? JSONDecoder().decode([String: String].self, from: data) else { return [:] }
        return entries
    }()
    static func text(_ source: String) -> String {
        let key = source.trimmingCharacters(in: .whitespacesAndNewlines)
        guard english, let value = catalog[key] else { return source }
        return source.replacingOccurrences(of: key, with: value)
    }
}

final class PipApp: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    var window: NSWindow!
    var web: WKWebView!
    var origin: URL?
    var connecting = false
    private var pendingPage: String?
    private var downloads: [ObjectIdentifier: DownloadTarget] = [:]
    var chooseDestination: (String, NSWindow, @escaping (URL?) -> Void) -> Void = PipApp.savePanel
    let status = NSTextField(wrappingLabelWithString: "")
    var statusItem: NSStatusItem!
    func action(_ title: String, _ selector: Selector, key: String = "") -> NSMenuItem {
        let item = NSMenuItem(title: title, action: selector, keyEquivalent: key)
        item.target = self
        return item
    }
    private func setUpMenus() {
        let menu = NSMenu()
        let appMenu = NSMenu(title: "Pip")
        appMenu.addItem(action(MacLanguage.text("打开工作台"), #selector(showWindow), key: "1"))
        appMenu.addItem(action(MacLanguage.text("连接设置"), #selector(settings), key: ","))
        appMenu.addItem(action(MacLanguage.text("远程设备"), #selector(devices)))
        appMenu.addItem(action(MacLanguage.text("重新连接工作台"), #selector(connect), key: "r"))
        appMenu.addItem(action(MacLanguage.text("停止后台服务…"), #selector(stopBackend)))
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: MacLanguage.text("退出 Pip"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        menu.addItem(withTitle: "Pip", action: nil, keyEquivalent: "").submenu = appMenu
        let edit = NSMenu(title: MacLanguage.text("编辑"))
        for (title, selector, key) in [(MacLanguage.text("撤销"),"undo:","z"), (MacLanguage.text("剪切"),"cut:","x"), (MacLanguage.text("复制"),"copy:","c"), (MacLanguage.text("粘贴"),"paste:","v"), (MacLanguage.text("全选"),"selectAll:","a")] {
            edit.addItem(withTitle: title, action: NSSelectorFromString(selector), keyEquivalent: key)
        }
        menu.addItem(withTitle: MacLanguage.text("编辑"), action: nil, keyEquivalent: "").submenu = edit
        NSApp.mainMenu = menu
        statusItem.button?.title = "Pip"
        statusItem.menu = appMenu.copy() as? NSMenu
    }
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        setUpMenus()
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1160, height: 780),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.minSize = NSSize(width: 680, height: 480)
        window.title = "Pip"
        window.isReleasedWhenClosed = false
        window.center()
        window.setFrameAutosaveName("PipWorkbench")
        let container = NSVisualEffectView()
        container.material = .underWindowBackground
        container.blendingMode = .behindWindow
        container.state = .followsWindowActiveState
        let configuration = WKWebViewConfiguration()
        configuration.applicationNameForUserAgent = MacLanguage.english ? "PipDesktop/1.0 PipLocale/en" : "PipDesktop/1.0"
        web = WKWebView(frame: .zero, configuration: configuration)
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
    func host(_ args: [String], onError: ((String) -> Void)? = nil, completion: @escaping (JSON) -> Void) {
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
                    throw NSError(domain: "Pip", code: 1, userInfo: [NSLocalizedDescriptionKey: message.isEmpty ? MacLanguage.text("后台服务响应无效。") : message])
                }
                DispatchQueue.main.async { completion(json) }
            } catch {
                DispatchQueue.main.async {
                    if let onError = onError { onError(error.localizedDescription) }
                    else { self.message(MacLanguage.text("无法完成操作"), error.localizedDescription) }
                }
            }
        }
    }
    func message(_ title: String, _ info: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = info
        alert.addButton(withTitle: MacLanguage.text("好"))
        alert.runModal()
    }
    @objc func connect() {
        guard !connecting else { return }
        connecting = true
        status.isHidden = false
        status.stringValue = MacLanguage.text("正在连接 Pip 工作台…")
        host(["open"], onError: { error in
            self.connecting = false
            self.status.stringValue = MacLanguage.text("工作台尚未连接。\n") + error
        }) { state in self.openSession(state) }
    }
    private func openSession(_ state: JSON, connectionApplied: Bool = false) {
        guard let path = state["url"] as? String, let url = URL(string: path), let cookie = state["cookie"] as? String,
              let session = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": cookie], for: url).first else {
            connecting = false
            status.isHidden = false
            status.stringValue = MacLanguage.text("本机会话数据无效。请从 Pip 菜单重新连接。")
            return
        }
        origin = url
        web.configuration.websiteDataStore.httpCookieStore.setCookie(session) {
            var target = URLComponents(url: url, resolvingAgainstBaseURL: false)
            target?.fragment = self.pendingPage
            if connectionApplied { target?.queryItems = [URLQueryItem(name: "connection", value: "applied")] }
            self.pendingPage = nil
            self.connecting = false
            let next = target?.url ?? url
            if self.web.url == next { self.web.reload() }
            else { self.web.load(URLRequest(url: next)) }
        }
    }
    @objc func settings() { showSettings("connection") }
    @objc func devices() { showSettings("devices") }
    private func showSettings(_ section: String) {
        showWindow()
        pendingPage = "settings/" + section
        guard !connecting, !web.isHidden, let url = origin,
              var target = URLComponents(url: url, resolvingAgainstBaseURL: false) else { connect(); return }
        target.fragment = pendingPage
        pendingPage = nil
        if let url = target.url { web.load(URLRequest(url: url)) }
    }
    private func applyConnection(_ command: String) {
        guard !connecting else { return }
        connecting = true
        host([command], onError: { error in
            self.connecting = false
            guard let data = try? JSONSerialization.data(withJSONObject: error, options: .fragmentsAllowed),
                  let encoded = String(data: data, encoding: .utf8) else { return }
            self.web.evaluateJavaScript("window.dispatchEvent(new CustomEvent('pip:connection-error',{detail:" + encoded + "}))")
        }) { state in
            self.pendingPage = "settings/connection"
            self.openSession(state, connectionApplied: true)
        }
    }
    private func chooseCodex() {
        guard !connecting, window.attachedSheet == nil, let source = web.url,
              source.path == "/", source.fragment == "settings/connection" else { return }
        let panel = NSOpenPanel()
        panel.title = MacLanguage.text("选择 Codex 可执行文件")
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.treatsFilePackagesAsDirectories = true
        panel.beginSheetModal(for: window) { response in
            guard response == .OK, let selected = panel.url, self.web.url == source, !self.connecting,
                  let data = try? JSONSerialization.data(withJSONObject: selected.path, options: .fragmentsAllowed),
                  let encoded = String(data: data, encoding: .utf8) else { return }
            self.web.evaluateJavaScript("window.dispatchEvent(new CustomEvent('pip:codex-selected',{detail:" + encoded + "}))")
        }
    }
    @objc func stopBackend() {
        let alert = NSAlert()
        alert.messageText = MacLanguage.text("停止 Pip 后台服务？")
        alert.informativeText = MacLanguage.text("正在运行的任务可能中断。服务停止期间无法远程访问或执行定时工作。")
        alert.addButton(withTitle: MacLanguage.text("取消"))
        alert.addButton(withTitle: MacLanguage.text("停止服务"))
        if alert.runModal() == .alertSecondButtonReturn {
            host(["shutdown"]) { _ in self.web.stopLoading(); self.origin = nil
                self.web.isHidden = true; self.status.isHidden = false; self.status.stringValue = MacLanguage.text("后台服务已停止。选择「Pip → 重新连接工作台」可启动。") }
        }
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        web.isHidden = false
        status.isHidden = true
        guard let host = origin, let url = webView.url,
              url.scheme == host.scheme, url.host == host.host, url.port == host.port else { return }
        webView.evaluateJavaScript("localStorage.getItem('pip.language')") { [weak self] value, _ in
            guard let app = self, let language = value as? String,
                  ["en", "zh-CN"].contains(language), MacLanguage.english != (language == "en") else { return }
            UserDefaults.standard.set(language, forKey: "PipInterfaceLanguage")
            app.setUpMenus()
        }
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code == NSURLErrorCancelled { return }
        status.isHidden = false
        status.stringValue = MacLanguage.text("工作台连接失败。请从 Pip 菜单重新连接。")
    }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        let local = url.scheme == origin?.scheme && url.host == origin?.host && url.port == origin?.port
        if local && ["/_pip/apply-connection", "/_pip/enable-lan", "/_pip/choose-codex"].contains(url.path) {
            decisionHandler(.cancel)
            guard action.navigationType == .linkActivated, action.targetFrame?.isMainFrame == true, url.query == nil,
                  web.url?.path == "/", web.url?.fragment == "settings/connection" else { return }
            DispatchQueue.main.async {
                if url.path == "/_pip/choose-codex" { self.chooseCodex() }
                else { self.applyConnection(url.path == "/_pip/enable-lan" ? "enable-lan" : "apply-connection") }
            }
            return
        }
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
            do {
                let target = try DownloadTarget(destination)
                self.downloads[ObjectIdentifier(download)] = target
                completionHandler(target.temporary)
            } catch {
                completionHandler(nil)
                self.message(MacLanguage.text("无法保存下载"), error.localizedDescription)
            }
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
        do {
            if let copy = try target.save() {
                message(MacLanguage.text("目标文件已变化"), MacLanguage.text("下载已另存为：\n") + copy.path)
            }
        } catch {
            message(MacLanguage.text("保存失败"), error.localizedDescription)
        }
        target.discard()
    }
    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloads.removeValue(forKey: ObjectIdentifier(download))?.discard()
        if (error as NSError).code != NSURLErrorCancelled { message(MacLanguage.text("下载失败"), error.localizedDescription) }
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
        alert.addButton(withTitle: MacLanguage.text("确认")); alert.addButton(withTitle: MacLanguage.text("取消"))
        alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
    }
}
