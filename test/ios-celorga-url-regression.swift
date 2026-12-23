import Foundation

// The iOS app parses celorga:// URLs with the shared fixture the runtime uses.
struct Case: Decodable {
  let url: String
  let target: String?
}

struct Fixture: Decodable {
  let parse: [Case]
}

@main
struct CelorgaURLRegression {
  static func main() throws {
    let path = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "test/fixtures/celorga-urls.json"
    let fixture = try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
    var failures: [String] = []
    for item in fixture.parse where MobileCelorgaURL.target(item.url) != item.target {
      failures.append("\(item.url): expected \(item.target ?? "nil"), got \(MobileCelorgaURL.target(item.url) ?? "nil")")
    }
    if MobileCelorgaURL.threadID("org2-chat:c16f31b8-de3c-49df-a011-dc2bc623e21e")
      != UUID(uuidString: "C16F31B8-DE3C-49DF-A011-DC2BC623E21E") {
      failures.append("thread target did not yield its UUID")
    }
    if MobileCelorgaURL.threadID("id:c16f31b8-de3c-49df-a011-dc2bc623e21e") != nil {
      failures.append("an ID target opened as a thread")
    }
    if let url = URL(string: "celorga://thread/c16f31b8-de3c-49df-a011-dc2bc623e21e"),
       MobileCelorgaURL.target(url) != "org2-chat:c16f31b8-de3c-49df-a011-dc2bc623e21e" {
      failures.append("URL overload disagreed with the string parser")
    }
    if !failures.isEmpty {
      FileHandle.standardError.write(Data((failures.joined(separator: "\n") + "\n").utf8))
      exit(1)
    }
    print("iOS celorga:// URLs match the shared fixture")
  }
}
