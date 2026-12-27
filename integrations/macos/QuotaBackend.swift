import Foundation

struct QuotaBackend: Decodable {
    let url: String?

    var usageURL: URL? {
        guard let url, var parts = URLComponents(string: url),
              ["http", "https"].contains(parts.scheme?.lowercased()),
              ["127.0.0.1", "localhost", "[::1]"].contains(parts.host?.lowercased()),
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              (1...65535).contains(parts.port ?? 80),
              ["/v1", "/v1/"].contains(parts.path) else { return nil }
        parts.path = "/api/accounts/usage"
        return parts.url
    }

    static func rows(_ data: Data, status: Int?, now: Date = Date()) -> [String] {
        switch status {
        case 401, 403: return ["— (access denied)"]
        case 404, 405, 501: return ["— (unsupported)"]
        case 200: break
        default: return ["— (fetch failed)"]
        }
        // Decode accounts and windows independently so a malformed sibling cannot hide a valid reading.
        guard let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let accounts = body["accounts"] as? [Any] else { return ["— (invalid response)"] }
        if accounts.isEmpty { return ["— (no accounts)"] }
        return accounts.enumerated().map { index, account in
            let label = accounts.count == 1 ? "" : "Account \(index + 1)    "
            return label + reading(account, now: now)
        }
    }

    private static func reading(_ value: Any, now: Date) -> String {
        guard let account = value as? [String: Any] else { return "— (invalid data)" }
        if let error = account["error"], error as? String != "" { return "— (refresh failed)" }
        switch account["state"] as? String {
        case "disabled": return "— (disabled)"
        case "auth_required": return "— (sign-in required)"
        case "initializing", "unavailable": return "— (unavailable)"
        case "ready", "cooldown": break
        default: return "— (invalid data)"
        }
        guard let usage = account["usage"] as? [String: Any] else { return "— (not reported)" }
        guard let fetched = date(usage["fetched_at"]), fetched <= now else { return "— (invalid timestamp)" }
        let age = now.timeIntervalSince(fetched)
        // The backend normally refreshes every ten minutes. Polling its cache does not renew the sample.
        guard age < 15 * 60 else { return "— (stale)" }
        let current = remaining(usage["current"], now: now)
        let weekly = remaining(usage["weekly"], now: now)
        let updated = age < 60 ? "<1m ago" : "\(Int(age / 60))m ago"
        return "5h \(current)    Weekly \(weekly)    \(updated)"
    }

    private static func date(_ value: Any?) -> Date? {
        guard let text = value as? String else { return nil }
        let format = Date.ISO8601FormatStyle(includingFractionalSeconds: text.contains("."))
        return text.wholeMatch(of: format)?.output
    }

    private static func remaining(_ value: Any?, now: Date) -> String {
        guard let window = value as? [String: Any],
              let ratio = window["used_ratio"] as? NSNumber, CFGetTypeID(ratio) != CFBooleanGetTypeID(),
              (0...1).contains(ratio.doubleValue),
              let reset = date(window["reset_at"]) else { return "—" }
        guard reset > now else { return "— (stale)" }
        let used = ratio.doubleValue
        if used == 1 { return "Exhausted" }
        if used == 0 { return "100%" }
        if used > 0.99 { return "<1%" }
        if used < 0.01 { return ">99%" }
        return "\(Int((100 - used * 100).rounded()))%"
    }
}
