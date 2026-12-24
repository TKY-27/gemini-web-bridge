import AppKit

private struct Config: Decodable {
    let port: UInt16
    let token: String
}

private struct Metrics: Decodable {
    let active, success, errors: UInt64
}

@MainActor
final class BridgeMenu: NSObject, NSMenuDelegate, URLSessionTaskDelegate {
    let menu = NSMenu()
    private let active = NSMenuItem()
    private let success = NSMenuItem()
    private let errors = NSMenuItem()
    private let session: URLSession
    private var polling: Task<Void, Never>?

    override init() {
        let settings = URLSessionConfiguration.ephemeral
        settings.connectionProxyDictionary = [:]
        settings.timeoutIntervalForResource = 3
        session = URLSession(configuration: settings)
        super.init()
        menu.delegate = self
        menu.addItem(withTitle: "Gemini Web Bridge", action: nil, keyEquivalent: "")
        menu.addItem(.separator())
        for row in [active, success, errors] { menu.addItem(row) }
        menu.addItem(.separator())
        menu.addItem(withTitle: "Quit Monitor", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    }

    func menuWillOpen(_ menu: NSMenu) {
        show("Connecting…")
        polling = Task {
            while !Task.isCancelled {
                await refresh()
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
        }
    }

    func menuDidClose(_ menu: NSMenu) {
        polling?.cancel()
        polling = nil
    }

    private func show(_ message: String, _ metrics: Metrics? = nil) {
        active.title = message
        success.isHidden = metrics == nil
        errors.isHidden = metrics == nil
        if let metrics {
            success.title = "Successful requests    \(metrics.success)"
            errors.title = "Failed requests    \(metrics.errors)"
        }
    }

    private func refresh() async {
        let file = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".gemini-web-bridge/config.json")
        guard let data = try? Data(contentsOf: file),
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

    // The bridge token belongs only to the configured loopback endpoint.
    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
