import AppKit

@main
struct MenuTests {
    static func checkQuota() throws {
        let now = try Date("2026-06-01T12:00:00Z", strategy: .iso8601)
        let fresh = "2026-06-01T11:58:00.000000000Z"
        let reset = "2026-06-01T13:00:00Z"
        func rows(_ accounts: String, status: Int = 200) -> [String] {
            QuotaBackend.rows(Data(#"{"accounts":[\#(accounts)]}"#.utf8), status: status, now: now)
        }
        let mixed = rows("""
        {"state":"ready","usage":{"fetched_at":"\(fresh)","current":{"used_ratio":0.25,"reset_at":"\(reset)"}}},
        null,
        {"state":"ready","error":"private","usage":{"fetched_at":"\(fresh)","weekly":{"used_ratio":1,"reset_at":"\(reset)"}}},
        {"state":"cooldown","usage":{"fetched_at":"\(fresh)","current":{"used_ratio":true,"reset_at":"\(reset)"},
          "weekly":{"used_ratio":1,"reset_at":"\(reset)"}}},
        {"state":"ready","usage":{"fetched_at":"\(fresh)","current":{"used_ratio":1,"reset_at":"2026-06-01T12:00:00Z"},
          "weekly":{"used_ratio":0.999,"reset_at":"\(reset)"}}}
        """)
        precondition(mixed == [
            "Account 1    5h 75%    Weekly —    2m ago",
            "Account 2    — (invalid data)",
            "Account 3    — (refresh failed)",
            "Account 4    5h —    Weekly Exhausted    2m ago",
            "Account 5    5h — (stale)    Weekly <1%    2m ago",
        ], "\(mixed)")
        for (timestamp, expected) in [
            ("2026-06-01T11:45:00Z", "— (stale)"),
            ("2026-06-01T12:01:00Z", "— (invalid timestamp)"),
            (fresh + "junk", "— (invalid timestamp)"),
            (fresh, "5h 100%    Weekly —    2m ago"),
        ] {
            let value = rows("""
            {"state":"ready","usage":{"fetched_at":"\(timestamp)","current":{"used_ratio":0,"reset_at":"\(reset)"},
              "weekly":{"used_ratio":1.5,"reset_at":"\(reset)"}}}
            """)
            precondition(value == [expected], "\(value)")
        }
        precondition(rows("") == ["— (no accounts)"])
        precondition(rows("", status: 403) == ["— (access denied)"])
        precondition(rows("", status: 404) == ["— (unsupported)"])
        precondition(rows("", status: 429) == ["— (fetch failed)"])
        precondition(rows(#"{"state":"ready"}"#) == ["— (not reported)"])
        precondition(QuotaBackend.rows(Data("invalid".utf8), status: 200) == ["— (invalid response)"])
        for url in ["http://example.org/v1", "http://127.0.0.1@example.org/v1", "http://user@localhost/v1",
                    "file:///v1", "http://localhost/v1?key=value", "http://localhost:65536/v1"] {
            precondition(QuotaBackend(url: url).usageURL == nil)
        }
    }

    @MainActor
    static func main() async throws {
        try checkQuota()
        _ = NSApplication.shared
        let bridge = BridgeMenu(configFile: URL(fileURLWithPath: CommandLine.arguments[1]))
        let menu = bridge.menu
        func visible() -> [String] { menu.items.filter { !$0.isHidden }.map(\.title) }
        func waitFor(_ title: String) async throws {
            for _ in 0..<200 {
                if visible().contains(title) { return }
                try await Task.sleep(for: .milliseconds(25))
            }
            fatalError("Missing \(title) in \(visible())")
        }
        bridge.menuWillOpen(menu)
        try await waitFor("Successful requests    2")
        try await waitFor("Account 2    5h —    Weekly 80%    <1m ago")
        precondition(visible().contains("Per-harness quota    — (unsupported)"))
        precondition(visible().contains("Account 1    — (unavailable)"))
        precondition(menu.items.filter { $0.title.hasPrefix("Account ") }.allSatisfy { !$0.isEnabled })
        try await waitFor("— (fetch failed)")
        precondition(!visible().contains { $0.contains("Account") || $0.contains("%") })
        bridge.menuDidClose(menu)
    }
}
