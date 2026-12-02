import AppKit
import WebKit

// Runs in an isolated fixture workspace. The only substituted UI is the OS save-location picker.
@main struct DownloadCheck {
    static func main() {
        let raw = FileHandle.standardInput.readDataToEndOfFile()
        guard let json = (try? JSONSerialization.jsonObject(with: raw)) as? JSON,
              let text = json["url"] as? String, let url = URL(string: text), let value = json["cookie"] as? String,
              let cookie = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": value], for: url).first else {
            fatalError("Local desktop session unavailable")
        }
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let host = PipApp()
        let destination = URL(fileURLWithPath: CommandLine.arguments[1])
        host.origin = url
        host.window = NSWindow(contentRect: NSRect(x: 0,y: 0,width: 840,height: 700), styleMask: [.titled], backing: .buffered, defer: false)
        let configuration = WKWebViewConfiguration()
        configuration.applicationNameForUserAgent = "PipDesktop/1.0"
        host.web = WKWebView(frame: .zero, configuration: configuration)
        host.web.navigationDelegate = host
        host.web.uiDelegate = host
        host.window.contentView = host.web
        host.chooseDestination = { name, _, finish in
            guard name == "native-asset.txt" else { fatalError("Unexpected suggested download name") }
            finish(destination)
        }
        host.web.configuration.websiteDataStore.httpCookieStore.setCookie(cookie) {
            host.web.load(URLRequest(url: url))
        }
        let deadline = Date().addingTimeInterval(30)
        let script = """
          (() => {
            if (!window.checkedSettings) {
              if (location.hash === '#settings/connection' && !document.getElementById('connection-content')?.hidden) {
                window.checkedSettings = true;
                location.hash = 'runs';
                return 'settings loaded';
              }
              return document.getElementById('shell')?.hidden === false ? 'workspace ready' : 'connecting';
            }
            const run = document.querySelector('a.row[href^="#runs/"]');
            const file = document.querySelector('a[download]');
            if (file && !window.downloaded) { window.downloaded = true; file.click(); return 'download requested'; }
            if (run && location.hash === '#runs') run.click();
            return document.querySelector('h1')?.textContent;
          })()
          """
        var last = ""
        var openedSettings = false
        _ = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { _ in
            if (try? String(contentsOf: destination, encoding: .utf8)) == "Pip native download\n" {
                print("WKWebView opened connection settings in the workbench and saved the verified result file.")
                exit(0)
            }
            if Date() > deadline { fputs("Download timed out: \(last)\n",stderr); exit(1) }
            host.web.evaluateJavaScript(script) { result, error in
                last = error?.localizedDescription ?? (result as? String ?? "")
                if last == "workspace ready" && !openedSettings {
                    openedSettings = true
                    host.settings()
                }
            }
        }
        app.run()
    }
}
