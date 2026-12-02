import XCTest
@testable import Org2Mobile

/// A reply's `#+begin_src choices` block renders as tappable options on the
/// phone, like it does in the Mac's chat.
final class MobileRemoteChoicesTests: XCTestCase {
  func testChoicesBlockBecomesItsOwnRenderedBlock() {
    let content = """
    Here are the options.
    #+begin_src choices :multiple
    Which sections should I draft?
    - Summary
    - [ ] Risks
    - Summary
    #+end_src
    Tell me.
    """

    let blocks = MobileRemoteMessageMarkup.renderedBlocks(for: content)

    XCTAssertEqual(blocks, [
      .text("Here are the options."),
      .choices(.init(prompt: "Which sections should I draft?", options: ["Summary", "Risks"], multiple: true)),
      .text("Tell me."),
    ])
  }

  func testUnterminatedOrEmptyChoicesStayLiteralText() {
    let unterminated = "#+begin_src choices\n- One"
    XCTAssertEqual(MobileRemoteMessageMarkup.renderedBlocks(for: unterminated), [.text(unterminated)])

    let empty = "#+begin_src choices\nJust a question\n#+end_src"
    XCTAssertEqual(MobileRemoteMessageMarkup.renderedBlocks(for: empty), [.text(empty)])
  }

  func testAnswerKeepsBlockOrderAndHonorsSingleChoice() {
    let single = MobileRemoteMessageMarkup.Choices(prompt: "", options: ["A", "B"], multiple: false)
    XCTAssertEqual(single.answer(selecting: ["B"]), "B")
    XCTAssertNil(single.answer(selecting: ["A", "B"]))
    XCTAssertNil(single.answer(selecting: ["C"]))

    let multiple = MobileRemoteMessageMarkup.Choices(prompt: "", options: ["A", "B", "C"], multiple: true)
    XCTAssertEqual(multiple.answer(selecting: ["C", "A"]), "A, C")
  }

  func testOnlyTheUnansweredReplyAcceptsAChoice() {
    func message(_ role: String) -> MobileRemoteChatMessage {
      MobileRemoteChatMessage(
        id: UUID(), role: role, content: "", attachmentNames: [], createdAt: Date(),
        deliveryStatus: "sent", deliveryKind: nil, sendFailure: nil, authorRuntime: nil,
        authorDestinationID: nil, authorDestinationName: nil, audience: nil,
        audienceDestinationNames: nil, isRoomDispatchCopy: false, roomRoundID: nil
      )
    }
    let answered = message("assistant")
    let reply = message("user")
    let latest = message("assistant")
    let messages = [answered, reply, latest]

    XCTAssertFalse(MobileRemoteMessageMarkup.acceptsChoiceAnswer(messageID: answered.id, in: messages, isBusy: false))
    XCTAssertFalse(MobileRemoteMessageMarkup.acceptsChoiceAnswer(messageID: reply.id, in: messages, isBusy: false))
    XCTAssertTrue(MobileRemoteMessageMarkup.acceptsChoiceAnswer(messageID: latest.id, in: messages, isBusy: false))
    XCTAssertFalse(MobileRemoteMessageMarkup.acceptsChoiceAnswer(messageID: latest.id, in: messages, isBusy: true))
  }
}
