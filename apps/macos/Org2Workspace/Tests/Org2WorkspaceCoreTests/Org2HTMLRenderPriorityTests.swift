import XCTest
@testable import Org2WorkspaceCore

final class Org2HTMLRenderPriorityTests: XCTestCase {
  func testVisibleWorkRunsBeforeQueuedBackgroundWork() {
    var queue = Org2HTMLRenderQueue<String>()
    queue.push("cache warm", priority: .idle)
    queue.push("reasoning trace", priority: .background)
    queue.push("older message", priority: .normal)
    queue.push("publication", priority: .background)
    queue.push("newer message", priority: .normal)
    queue.push("visible document", priority: .immediate)
    queue.push("editor preview", priority: .high)

    var order: [String] = []
    while let next = queue.popNext() { order.append(next) }

    XCTAssertEqual(order, [
      "visible document",
      "editor preview",
      "older message",
      "newer message",
      "reasoning trace",
      "publication",
      "cache warm",
    ])
    XCTAssertTrue(queue.isEmpty)
  }

  func testLateUrgentRequestOvertakesEarlierBacklog() {
    var queue = Org2HTMLRenderQueue<Int>()
    for index in 0..<50 { queue.push(index, priority: .background) }
    XCTAssertEqual(queue.popNext(), 0)
    queue.push(999, priority: .immediate)
    XCTAssertEqual(queue.popNext(), 999)
    XCTAssertEqual(queue.popNext(), 1)
    XCTAssertEqual(queue.count, 48)
  }

  func testCallerTaskPriorityMapsToARenderClass() {
    XCTAssertEqual(Org2HTMLRenderPriority.inferred(from: .high), .high)
    XCTAssertEqual(Org2HTMLRenderPriority.inferred(from: .userInitiated), .high)
    XCTAssertEqual(Org2HTMLRenderPriority.inferred(from: .medium), .normal)
    XCTAssertEqual(Org2HTMLRenderPriority.inferred(from: .utility), .background)
    XCTAssertEqual(Org2HTMLRenderPriority.inferred(from: .background), .idle)
  }
}
