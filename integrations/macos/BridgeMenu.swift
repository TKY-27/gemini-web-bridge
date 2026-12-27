import AppKit

private struct Config: Decodable {
    let port: UInt16
    let token: String
}

private struct Metrics: Decodable {
    let active, success, errors: UInt64
}

private extension NSMenuItem {
    // Keep read-only values legible without making them selectable commands.
    @MainActor func showReading(_ text: String) {
        guard title != text else { return }
        title = text
        isEnabled = false
        let label = NSTextField(labelWithString: text)
        label.font = .menuFont(ofSize: 0)
        let line = NSStackView(views: [label])
        line.edgeInsets = NSEdgeInsets(top: 4, left: 16, bottom: 4, right: 16)
        line.setFrameSize(line.fittingSize)
        view = line
    }
}

@MainActor
final class BridgeMenu: NSObject, NSMenuDelegate, URLSessionTaskDelegate {
    let menu = NSMenu()
    private let active = NSMenuItem()
    private let success = NSMenuItem()
    private let errors = NSMenuItem()
    private let quotaEnd = NSMenuItem.separator()
    private var quotaRows: [NSMenuItem] = []
    private let configFile: URL
    private let session: URLSession
    private var polling: [Task<Void, Never>] = []

    init(configFile: URL = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".gemini-web-bridge/config.json")) {
        self.configFile = configFile
        let settings = URLSessionConfiguration.ephemeral
        settings.connectionProxyDictionary = [:]
        settings.timeoutIntervalForResource = 3
        settings.httpCookieStorage = nil
        settings.urlCredentialStorage = nil
        settings.urlCache = nil
        session = URLSession(configuration: settings)
        super.init()
        menu.delegate = self
        menu.addItem(withTitle: "Gemini Web Bridge", action: nil, keyEquivalent: "")
        menu.addItem(.separator())
        for row in [active, success, errors] { menu.addItem(row) }
        menu.addItem(.separator())
        let harnessQuota = NSMenuItem()
        harnessQuota.showReading("Per-harness quota    — (unsupported)")
        menu.addItem(harnessQuota)
        menu.addItem(withTitle: "Shared Gemini quota remaining", action: nil, keyEquivalent: "")
        menu.addItem(quotaEnd)
        menu.addItem(withTitle: "Quit Monitor", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    }

    func menuWillOpen(_ menu: NSMenu) {
        show("Connecting…")
        showQuota(["— (loading)"])
        polling = [refreshMetrics, refreshQuota].map { refresh in
            Task {
                while !Task.isCancelled {
                    await refresh()
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                }
            }
        }
    }

    func menuDidClose(_ menu: NSMenu) {
        for task in polling { task.cancel() }
        polling.removeAll()
    }

    private func show(_ message: String, _ metrics: Metrics? = nil) {
        active.showReading(message)
        success.isHidden = metrics == nil
        errors.isHidden = metrics == nil
        if let metrics {
            success.showReading("Successful requests    \(metrics.success)")
            errors.showReading("Failed requests    \(metrics.errors)")
        }
    }

    private func refreshMetrics() async {
        guard let data = try? Data(contentsOf: configFile),
              let config = try? JSONDecoder().decode(Config.self, from: data),
              config.port > 0, !config.token.isEmpty,
              config.token.utf8.allSatisfy({ (33...126).contains($0) }),
              let url = URL(string: "http://127.0.0.1:\(config.port)/v1/metrics")
        else { return show("Check bridge configuration") }

        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.setValue("Bearer " + config.token, forHTTPHeaderField: "Authorization")
        do {
            let (data, response) = try await session.data(for: request, delegate: self)
            guard !Task.isCancelled else { return }
            let status = (response as? HTTPURLResponse)?.statusCode
            if status == 401 { return show("Gateway rejected the token") }
            guard status == 200, let metrics = try? JSONDecoder().decode(Metrics.self, from: data)
            else { return show("Metrics unavailable") }
            show("Active requests    \(metrics.active)", metrics)
        } catch {
            if !Task.isCancelled { show("Gateway unavailable") }
        }
    }

    private func showQuota(_ titles: [String]) {
        while quotaRows.count > titles.count { menu.removeItem(quotaRows.removeLast()) }
        while quotaRows.count < titles.count {
            let row = NSMenuItem()
            menu.insertItem(row, at: menu.index(of: quotaEnd))
            quotaRows.append(row)
        }
        for (row, title) in zip(quotaRows, titles) { row.showReading(title) }
    }

    private func refreshQuota() async {
        guard let data = try? Data(contentsOf: configFile),
              let backend = try? JSONDecoder().decode(QuotaBackend.self, from: data)
        else { return showQuota(["— (invalid configuration)"]) }
        guard let url = backend.usageURL else { return showQuota(["— (unsupported)"]) }

        // Read only the local account cache. Never forward the gateway token or force a Google refresh.
        do {
            let (data, response) = try await session.data(for: URLRequest(url: url), delegate: self)
            guard !Task.isCancelled else { return }
            showQuota(QuotaBackend.rows(data, status: (response as? HTTPURLResponse)?.statusCode))
        } catch {
            if !Task.isCancelled { showQuota(["— (fetch failed)"]) }
        }
    }

    // The bridge token belongs only to the configured loopback endpoint.
    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
