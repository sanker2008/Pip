import AppKit

extension PipApp {
    @objc func settings() {
        host(["settings"]) { data in
            let options = data["network"] as? [[String: String]] ?? []
            let network = NSPopUpButton()
            for n in options { network.addItem(withTitle: (n["name"] ?? "") + " · " + (n["address"] ?? "")) }
            network.selectItem(at: options.firstIndex { $0["address"] == data["address"] as? String } ?? 0)
            let relay = NSTextField(string: data["relay"] as? String ?? "")
            relay.placeholderString = "https://relay.example.com"
            let exe = NSTextField(string: data["codexExe"] as? String ?? "")
            exe.placeholderString = "自动查找 codex"
            let info = NSTextField(wrappingLabelWithString: (data["url"] as? String ?? "") + "\n配对码 " + (data["pin"] as? String ?? ""))
            info.isSelectable = true
            let form = NSStackView(views: [NSTextField(labelWithString: "监听网卡"), network,
                NSTextField(labelWithString: "HTTPS 中继地址"), relay, NSTextField(labelWithString: "Codex CLI 路径"), exe, info])
            form.orientation = .vertical; form.alignment = .leading; form.spacing = 8
            form.frame = NSRect(x: 0, y: 0, width: 400, height: 205)
            for field in [network, relay, exe] as [NSView] { field.widthAnchor.constraint(equalToConstant: 400).isActive = true }
            let alert = NSAlert()
            alert.messageText = "连接设置"
            alert.informativeText = "局域网设备可以通过所选网卡访问。保存后网页入口会重新连接。"
            alert.accessoryView = form
            alert.addButton(withTitle: "保存并连接"); alert.addButton(withTitle: "取消"); alert.addButton(withTitle: "刷新配对码")
            switch alert.runModal() {
            case .alertFirstButtonReturn:
                guard options.indices.contains(network.indexOfSelectedItem) else { return }
                let config = ["address": options[network.indexOfSelectedItem]["address"] ?? "", "relay": relay.stringValue.trimmingCharacters(in: .whitespacesAndNewlines), "codexExe": exe.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)]
                guard let raw = try? JSONSerialization.data(withJSONObject: config), let text = String(data: raw, encoding: .utf8) else { return }
                self.host(["configure", text]) { _ in self.connect() }
            case .alertThirdButtonReturn:
                self.host(["refresh-pin"]) { _ in self.settings() }
            default: break
            }
        }
    }
    @objc func devices() { deviceAction("/status") }
    func deviceAction(_ path: String) {
        host(["remote", path]) { data in
            let alert = NSAlert()
            let enabled = data["enabled"] as? Bool ?? false, online = data["online"] as? Bool ?? false
            let code = data["code"] as? String
            let phones = data["phones"] as? [JSON] ?? []
            alert.messageText = "远程设备"
            alert.informativeText = (enabled ? (online ? "中继已连接" : "正在连接中继") : "远程访问已关闭") + " · 已授权 " + String(phones.count) + " 部设备"
            let stack = NSStackView()
            stack.orientation = .vertical
            stack.alignment = .leading
            if let source = data["image"] as? String, let bytes = Data(base64Encoded: String(source.split(separator: ",").last ?? "")),
               let image = NSImage(data: bytes) {
                let qr = NSImageView(image: image)
                qr.widthAnchor.constraint(equalToConstant: 195).isActive = true
                qr.heightAnchor.constraint(equalToConstant: 195).isActive = true
                stack.addArrangedSubview(qr)
                stack.addArrangedSubview(NSTextField(labelWithString: "手机扫码后，点刷新核对数字。"))
            }
            if let code = code { stack.addArrangedSubview(NSTextField(labelWithString: "请核对手机上的数字：" + code)) }
            let choices = NSPopUpButton()
            if !phones.isEmpty {
                for p in phones {
                    let name = p["name"] as? String ?? ""
                    choices.addItem(withTitle: name.isEmpty ? "手机 " + String((p["id"] as? String ?? "").suffix(6)) : name)
                }
                stack.addArrangedSubview(choices)
            }
            stack.layoutSubtreeIfNeeded()
            stack.frame.size = stack.fittingSize
            if stack.arrangedSubviews.count > 0 { alert.accessoryView = stack }
            var actions: [String] = []
            func button(_ title: String, _ path: String) { alert.addButton(withTitle: title); actions.append(path) }
            button("完成", "")
            if let code = code { button("允许这部手机", "/approve/" + code) }
            else if online { button("生成配对码", "/invite") }
            button("刷新", "/status")
            if !phones.isEmpty { button("撤销所选设备", "revoke") }
            button(enabled ? "关闭远程" : "开启远程", enabled ? "/disable" : "/enable")
            let index = alert.runModal().rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
            guard actions.indices.contains(index) else { return }
            let action = actions[index]
            if action == "revoke" {
                guard phones.indices.contains(choices.indexOfSelectedItem), let id = phones[choices.indexOfSelectedItem]["id"] as? String else { return }
                self.deviceAction("/revoke/" + id)
            } else if !action.isEmpty { self.deviceAction(action) }
        }
    }
}
