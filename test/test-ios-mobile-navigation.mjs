import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import "./test-ios-transcript.mjs";
import "./test-mobile-document.mjs";

const contentView = readFileSync(
  resolve("apps/ios/Org2Mobile/Org2Mobile/ContentView.swift"),
  "utf8",
);
const remoteViews = readFileSync(
  resolve("apps/ios/Org2Mobile/Org2Mobile/MobileRemoteViews.swift"),
  "utf8",
);
const remoteStore = readFileSync(
  resolve("apps/ios/Org2Mobile/Org2Mobile/MobileRemoteStore.swift"),
  "utf8",
);
const corpusStore = readFileSync(
  resolve("apps/ios/Org2Mobile/Org2Mobile/CorpusStore.swift"),
  "utf8",
);
const mobileCaptureSupport = readFileSync(
  resolve("apps/ios/Org2Mobile/Org2Mobile/MobileCaptureSupport.swift"),
  "utf8",
);
const mobileCallTranscriptImport = readFileSync(
  resolve("apps/ios/Org2Mobile/Org2Mobile/MobileCallTranscriptImport.swift"),
  "utf8",
);
const shareExtension = readFileSync(
  resolve("apps/ios/Org2Mobile/Org2ShareExtension/ShareViewController.swift"),
  "utf8",
);
const appSource = readFileSync(
  resolve("apps/ios/Org2Mobile/Org2Mobile/Org2MobileApp.swift"),
  "utf8",
);
const remoteCoordinator = readFileSync(
  resolve("apps/macos/Org2Workspace/Sources/Org2WorkspaceCore/MobileRemoteCoordinator.swift"),
  "utf8",
);

const workspaceTabs = contentView.slice(
  contentView.indexOf("private struct WorkspaceTabs"),
  contentView.indexOf("private struct AgendaView"),
);
// Two bottom tabs, like a messaging app: Chat and Capture. Agenda,
// Approvals, and Files move to the sidebar.
assert.match(workspaceTabs, /Label\("Chat", systemImage: "bubble\.left\.and\.bubble\.right"\)/);
assert.match(workspaceTabs, /Label\("Capture", systemImage: "square\.and\.pencil"\)/);
assert.doesNotMatch(workspaceTabs, /Label\("Agenda"|Label\("Files"/);
assert.match(workspaceTabs, /case \.newChat:[\s\S]*MobileQuickChatView/);
assert.match(workspaceTabs, /openAgenda: \{ show\(\.agenda\) \}/);
assert.match(workspaceTabs, /openFiles: \{ show\(\.files\) \}/);
assert.match(workspaceTabs, /\.org2OpenMobileNewChat[\s\S]*show\(\.newChat\)/, "A chat's pencil returns to a new chat");
assert.match(
  workspaceTabs,
  /if selected == \.chat, tab == \.chat, route != \.newChat \{\s*route = \.newChat/,
  "Re-tapping Chat starts a new chat",
);
assert.doesNotMatch(workspaceTabs, /Label\("Remote"/);
assert.doesNotMatch(workspaceTabs, /Label\("Workflows"/);
assert.match(workspaceTabs, /case \.thread\(let threadID\):[\s\S]*MobileRemoteThreadView/);
assert.match(
  workspaceTabs,
  /MobileRemoteThreadView\(threadID: threadID\)[\s\S]*?\.id\(threadID\)/,
  "Each sidebar-selected chat should have a distinct SwiftUI view identity",
);
assert.match(
  workspaceTabs,
  /\.simultaneousGesture\([\s\S]*DragGesture\([\s\S]*coordinateSpace: \.global[\s\S]*MobileSidebarEdgeSwipe\.shouldOpen/,
  "The workspace should recognize the sidebar reveal without replacing child gestures",
);
assert.match(
  workspaceTabs,
  /guard !isSidebarPresented,[\s\S]*startLocation: value\.startLocation,[\s\S]*translation: value\.translation/,
  "The edge swipe should only reveal a closed sidebar",
);

const sidebarEdgeSwipe = contentView.slice(
  contentView.indexOf("private enum MobileSidebarEdgeSwipe"),
  contentView.indexOf("private enum MobileWorkspaceRoute"),
);
assert.match(sidebarEdgeSwipe, /activationWidth: CGFloat = 24/);
assert.match(sidebarEdgeSwipe, /minimumHorizontalTravel: CGFloat = 44/);
assert.match(
  sidebarEdgeSwipe,
  /\(0\.\.\.activationWidth\)\.contains\(startLocation\.x\)/,
  "Sidebar reveal gestures must begin at the physical left edge",
);
assert.match(
  sidebarEdgeSwipe,
  /translation\.width >= abs\(translation\.height\) \* horizontalDominance/,
  "Vertical scrolling should not open the sidebar",
);

const newNote = contentView.slice(
  contentView.indexOf("private struct NewNoteView"),
  contentView.indexOf("private enum NewNoteFocusedField"),
);
assert.doesNotMatch(newNote, /Section\("Corpus"\)/);
assert.match(newNote, /Menu \{[\s\S]*Photo Library[\s\S]*Camera/);
assert.match(newNote, /Button\("Save"\)/);
assert.match(newNote, /Label\("Import Phone Call", systemImage: "phone\.arrow\.down\.left"\)/);
assert.match(newNote, /MobileCallTranscriptImportView/);
assert.match(mobileCallTranscriptImport, /PasteButton\(payloadType: String\.self\)/);
assert.match(mobileCallTranscriptImport, /accessibilityLabel\("Paste Apple Transcript"\)/);
assert.match(mobileCallTranscriptImport, /Make sure everyone is willing to be recorded/);
assert.match(mobileCallTranscriptImport, /Verify the transcript before saving it/);
assert.doesNotMatch(
  mobileCallTranscriptImport,
  /UIPasteboard/,
  "Explicit transcript paste must use PasteButton without an extra paste-permission alert",
);
assert.match(mobileCallTranscriptImport, /SFSpeechURLRecognitionRequest\(url: url\)/);
assert.match(mobileCallTranscriptImport, /allowedContentTypes: \[\.audio\]/);
assert.doesNotMatch(
  mobileCallTranscriptImport,
  /AVAudioEngine/,
  "Call ingestion must use a completed recording, not attempt to tap live Phone audio",
);

assert.match(remoteViews, /struct MobileAISidebarView/);
assert.match(remoteViews, /sidebarButton\("New Chat", systemImage: "plus\.bubble", action: openQuickChat\)/);
assert.match(remoteViews, /sidebarButton\("Agenda", systemImage: "calendar", action: openAgenda\)/);
assert.match(remoteViews, /sidebarButton\("Approvals", systemImage: "checkmark\.seal", action: openApprovals\)/);

// The new chat has the full composer: photos, camera, dictation, and the
// agent, model, and reasoning, pinned to the bottom like a chat's.
{
  const quickChat = readFileSync(
    resolve("apps/ios/Org2Mobile/Org2Mobile/MobileQuickChatView.swift"),
    "utf8",
  );
  assert.match(quickChat, /\.safeAreaInset\(edge: \.bottom\)[\s\S]*composer/);
  assert.match(quickChat, /MobileRemoteComposerTextView\(/);
  assert.match(quickChat, /\.photosPicker\(/);
  assert.match(quickChat, /ImagePicker\(sourceType: \.camera\)/);
  assert.match(quickChat, /voiceTranscriber\.start\(\)/);
  assert.match(quickChat, /reasoningChoices\(forModel: model\)/);
  assert.match(quickChat, /attachments: sentAttachments/);
  assert.match(remoteViews, /attachments = pending\.attachments\s*sendMessage\(\)/);
}
assert.match(remoteViews, /sidebarButton\([\s\S]*?"External Threads"/);
const mobileSidebar = remoteViews.slice(
  remoteViews.indexOf("struct MobileAISidebarView"),
  remoteViews.indexOf("struct MobileSettingsView"),
);
assert.ok(
  mobileSidebar.indexOf('sidebarButton("Settings"') < mobileSidebar.indexOf('Section("Threads")'),
  "Settings should stay in the sidebar's fixed navigation group above chat threads",
);
assert.equal(
  mobileSidebar.match(/sidebarButton\("Settings"/g)?.length,
  1,
  "Settings should appear once in the mobile sidebar",
);
assert.match(
  remoteViews,
  /title: \{ "New \\\(\$0\.nameWithinMachine\) Chat" \},\s*systemImage: "plus\.bubble"/,
  "New-chat menus name each agent within its machine's section",
);
assert.match(
  remoteViews,
  /ForEach\(MobileRemoteDestinationGroup\.grouping\(destinations\)\)/,
  "Agent pickers group destinations by the machine they run on",
);
assert.match(remoteViews, /Section\("Projects"\)/);
assert.match(remoteViews, /Menu\("New Chat in Project", systemImage: "folder\.badge\.plus"\)/);
assert.match(remoteViews, /activeThreads\.filter \{ project\.contains\(\$0\.id\) \}/);
{
  const remoteModels = readFileSync(
    resolve("apps/ios/Org2Mobile/Org2Mobile/MobileRemoteModels.swift"),
    "utf8",
  );
  assert.match(
    remoteModels,
    /var runningFirst: \[MobileRemoteThreadSummary\] \{\s*filter\(\\\.isRunning\) \+ filter \{ !\$0\.isRunning \}/,
    "Running chats sort ahead of idle chats while keeping the host order",
  );
  const activeDefinitions = remoteViews.match(/remote\.threads\.filter \{ !\$0\.isSettled \}\.runningFirst/g) ?? [];
  assert.equal(activeDefinitions.length, 2, "Both the sidebar and the chat list order running chats first");
  assert.ok(
    remoteViews.indexOf('Section("Running")') < remoteViews.indexOf('Section("Threads")')
      && remoteViews.lastIndexOf('Section("Running")') < remoteViews.indexOf('Section("Chats")'),
    "A Running section sits above the idle chats in the sidebar and the chat list",
  );
}
assert.match(remoteViews, /remote\.setProjectMembership/);
assert.doesNotMatch(remoteViews, /New \(destination\.name\) Chat/);
assert.match(remoteViews, /struct MobileSettingsView/);
assert.match(remoteViews, /Text\("Reply Notifications"\)/);
assert.match(remoteViews, /Label\("Send Test Notification"/);
assert.match(remoteViews, /LabeledContent\("Endpoint", value: remote\.pairedEndpoint\)/);
assert.match(remoteViews, /Label\("Reconnect", systemImage: "arrow\.clockwise"\)/);
assert.match(remoteViews, /Button\("Pair Again", role: \.destructive\)/);

const mobileThreadView = remoteViews.slice(
  remoteViews.indexOf("struct MobileRemoteThreadView"),
  remoteViews.indexOf("struct MobileRemotePhotoThumbnail"),
);
assert.match(
  mobileThreadView,
  /\.task\(id: threadID\) \{[\s\S]*remote\.beginPolling\(threadID: threadID\)/,
  "Changing the selected chat should restart transcript polling",
);
assert.doesNotMatch(
  mobileThreadView,
  /\.onAppear \{[\s\S]{0,180}remote\.beginPolling/,
  "Transcript polling must not depend only on onAppear",
);
const mobileThreadScrollView = mobileThreadView.slice(
  mobileThreadView.indexOf("private func chatScrollView"),
  mobileThreadView.indexOf("private var composer"),
);
assert.doesNotMatch(
  mobileThreadScrollView,
  /LazyVStack/,
  "Chat transcripts must use exact row geometry so changing message heights cannot leave phantom space below the final row",
);
assert.match(mobileThreadScrollView, /MobileRemoteTranscriptPage\.make/);
assert.match(mobileThreadScrollView, /ForEach\(messages\[page\]\)/);
assert.doesNotMatch(mobileThreadScrollView, /ForEach\(detail\.messages/);
assert.match(mobileThreadScrollView, /Earlier messages/);
assert.match(mobileThreadScrollView, /Newer messages/);
assert.match(remoteViews, /MobileRemoteTranscriptPage\.preview\(content\)/);
assert.match(remoteViews, /Read full message/);
assert.match(remoteViews, /UITextView\(usingTextLayoutManager: true\)/);
assert.match(
  mobileThreadView,
  /private func scrollToBottomIfFollowing[\s\S]*scrollToBottom\(proxy: proxy, animated: false\)/,
  "Automatic transcript following must not animate through simultaneous composer and message layout changes",
);
assert.match(
  mobileThreadView,
  /if !isNearChatBottom[\s\S]*Button \{[\s\S]*scrollToBottom\(proxy: proxy, animated: true\)/,
  "The explicit jump-to-latest control should retain animated scrolling",
);

const composer = mobileThreadView.slice(
  mobileThreadView.indexOf("private var composer"),
  mobileThreadView.indexOf("private var composerActionsMenu"),
);
assert.match(composer, /MobileRemoteComposerTextView\(/);
assert.doesNotMatch(
  composer,
  /TextField\([^)]*axis: \.vertical/,
  "A vertical TextField scrolls a long draft back to the caret whenever polling redraws the thread",
);
const composerTextView = remoteViews.slice(
  remoteViews.indexOf("struct MobileRemoteComposerUITextView: UIViewRepresentable"),
  remoteViews.indexOf("struct MobileRemotePhotoThumbnail"),
);
assert.match(
  composerTextView,
  /guard view\.text != text, view\.markedTextRange == nil else \{ return \}/,
  "The composer must leave text and scroll position alone when the draft did not change",
);
assert.match(mobileThreadView, /newChatSetup/, "An empty chat offers agent and model pickers");
assert.match(mobileThreadView, /remote\.setDestination\(destination, threadID: threadID\)/);
assert.match(remoteStore, /status\?\.supportsThreadDestinationChange == true/, "Older hosts must not be asked to switch agents");
assert.match(remoteCoordinator, /case "destination":[\s\S]*setAIChatRemoteDestination/);
assert.match(
  remoteStore,
  /threadConfiguration = cachedConfiguration\(for: threadID\)/,
  "Opening a chat shows the destination's last known models immediately",
);

const createThread = remoteStore.slice(
  remoteStore.indexOf("func createThread("),
  remoteStore.indexOf("func refreshExternalThreads()"),
);
assert.match(createThread, /guard let threadID = response\.threadID/);
assert.match(createThread, /guard isConnected else/);
assert.doesNotMatch(createThread, /await refresh\(\)/);
assert.match(createThread, /Task \{ \[weak self\][\s\S]*refresh\(reportsErrors: false\)/);
assert.match(createThread, /projectID: project\?\.id/);
// Projects come from the merged list: a full list replaces them, a change-only
// list without projects keeps the phone's copy.
assert.match(remoteStore, /projects = merged\.projects/);
assert.match(
  readFileSync(resolve("apps/ios/Org2Mobile/Org2Mobile/MobileRemoteModels.swift"), "utf8"),
  /response\.projects \?\? currentProjects/,
);
assert.match(remoteStore, /\/v1\/threads\/\\\(threadID\.uuidString\)\/project/);

assert.match(corpusStore, /content\.title = "Celorga due today"/);
assert.match(remoteCoordinator, /title: "Celorga reply notifications"/);
assert.doesNotMatch(corpusStore, /content\.title = "Org2/);
assert.doesNotMatch(remoteCoordinator, /title: "Org2 reply notifications"/);
assert.match(remoteStore, /serverName = "Celorga on Mac"/);
assert.match(remoteStore, /storedServerName == "Org2 on Mac" \|\| storedServerName == "OpenOrg on Mac"/);
assert.match(mobileCaptureSupport, /mobileInboxFilename = "mobile-inbox\.org"/);
assert.match(contentView, /Notes go to mobile-inbox\.org on your host\./);

// The phone keeps no corpus: no folder picker, no local parser, and captures
// wait in the app-group outbox until the host stores them.
assert.doesNotMatch(contentView, /CorpusFolderPicker|isDocumentPickerPresented/);
assert.doesNotMatch(corpusStore, /startAccessingSecurityScopedResource|OrgParser|corpusBookmark"\)?\s*\?\?/);
assert.match(corpusStore, /removeLegacyLocalCorpusState/, "Old corpus bookmarks must be forgotten");
assert.match(corpusStore, /MobileCaptureOutbox\.enqueue\(item\)/);
assert.match(corpusStore, /MobileCaptureOutbox\.remove\(entryID: item\.entryID\)/);
assert.match(corpusStore, /return \(sent, error\.localizedDescription\)/, "A failed send keeps later notes queued in order");
assert.match(mobileCaptureSupport, /containerURL\(forSecurityApplicationGroupIdentifier: MobileCaptureWriter\.appGroupID\)/);
assert.match(shareExtension, /MobileCaptureOutbox\.enqueue\(capture\)/);
assert.doesNotMatch(shareExtension, /resolveSharedCorpusRoot|appendMobileNote\(/);
assert.match(remoteStore, /"\/v1\/capture\/attachment"/);
assert.match(remoteStore, /"\/v1\/corpus\/files"/);
assert.match(remoteStore, /"\/v1\/corpus\/search"/);
assert.match(remoteCoordinator, /case \("POST", "\/v1\/capture"\)/);
assert.match(appSource, /CorpusStore\.sendPendingCaptures\(remote: store\)/, "Background refresh sends queued captures");

console.log("iOS mobile navigation tests passed");

assert.match(remoteViews, /ForEach\(hasCurrentResults \? results : \[\]\)/, "Results must belong to the current query before they can be opened");

// The thread outputs chip mirrors the Mac AI chat header chip.
const threadView = remoteViews.slice(
  remoteViews.indexOf("struct MobileRemoteThreadView: View"),
  remoteViews.indexOf("private struct MobileRemoteBoundedMessageText"),
);
assert.match(threadView, /MobileRemoteThreadOutputsChip\(outputs: outputs\)/, "The thread toolbar should show the outputs chip");
assert.match(threadView, /\.task\(id: outputsSignature\)/, "Outputs should refresh when a reply lands, not per streamed token");
assert.match(threadView, /MobileRemoteTranscriptPage\.reveal\(messageID, in: messages\)/, "Jumping to a reply must page it into view first");
assert.match(remoteStore, /guard status\?\.supportsThreadOutputs == true else \{ return nil \}/, "Older hosts without outputs must not be queried");
assert.match(remoteStore, /"\/v1\/threads\/\\\(threadID\.uuidString\)\/outputs"/);
assert.match(remoteCoordinator, /components\[3\] == "outputs"/);
assert.match(remoteViews, /\.quickLookPreview\(\$quickLookURL\)/, "Published PDFs open in Quick Look after downloading from the host");
console.log("iOS thread outputs tests passed");

// On-device dictation: the composers use the downloaded Parakeet model
// through FluidAudio, and everything else keeps Apple Speech.
{
  const ios = "apps/ios/Org2Mobile";
  const read = (file) => readFileSync(resolve(ios, file), "utf8");
  const project = read("Org2Mobile.xcodeproj/project.pbxproj");
  const resolved = JSON.parse(read("Org2Mobile.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved"));
  const transcriber = read("Org2Mobile/MobileVoiceTranscriber.swift");
  const engine = read("Org2Mobile/MobileParakeetEngine.swift");
  const settings = read("Org2Mobile/MobileDictationSettings.swift");
  const quickChat = read("Org2Mobile/MobileQuickChatView.swift");
  const notice = readFileSync(resolve("third_party/fluidaudio/NOTICE.md"), "utf8");

  // One exact, reviewed FluidAudio release, the same in the project, the lock file, and the notice.
  const version = /repositoryURL = "https:\/\/github\.com\/FluidInference\/FluidAudio\.git";\s*requirement = \{\s*kind = exactVersion;\s*version = ([\d.]+);/.exec(project)?.[1];
  assert.ok(version, "The iOS project should pin FluidAudio to an exact version");
  const pin = resolved.pins.find((entry) => entry.identity === "fluidaudio");
  assert.equal(pin?.state.version, version, "Package.resolved should lock the pinned FluidAudio version");
  assert.ok(notice.includes(`FluidAudio v${version}`), "The notice should name the linked FluidAudio version");
  assert.ok(notice.includes(pin.state.revision), "The notice should name the linked FluidAudio commit");
  assert.doesNotMatch(project, /FluidVoice|Fluid-oss/, "Only the Apache-2.0 library is linked, never the GPL application");
  assert.ok(
    readFileSync(resolve("tools/ios-dictation-probe/Package.swift"), "utf8").includes(`exact: "${version}"`),
    "The Mac probe should run the FluidAudio version the app links",
  );
  assert.match(notice, /CC BY 4\.0/);
  assert.match(settings, /Parakeet TDT 0\.6B v2 \(CC BY 4\.0\)/, "Settings should attribute the model");

  // The model needs the microphone only; Apple Speech keeps its own permission.
  assert.match(transcriber, /if !usesOnDeviceModel \{\s*guard await requestSpeechAuthorization\(\) == \.authorized/);
  assert.match(transcriber, /allowsOnDeviceModel && MobileDictationModelStore\.shared\.usesOnDeviceModel/);
  assert.match(read("Org2Mobile/AudioApprovalController.swift"), /MobileVoiceTranscriber\(allowsOnDeviceModel: false\)/,
    "Audio approvals run in the background and stay on Apple Speech");
  assert.doesNotMatch(read("Org2Mobile/MobileCallTranscriptImport.swift"), /FluidAudio|MobileParakeet/);

  // Downloaded on request, kept out of backups, and removable.
  assert.match(engine, /static let version: AsrModelVersion = \.v2/);
  assert.match(engine, /isExcludedFromBackup = true/);
  assert.match(engine, /func remove\(\) throws/);
  assert.match(settings, /status == \.installed && isEnabled && sessionFailure == nil/);
  assert.match(remoteViews, /MobileDictationSettingsSection\(\)/, "Settings should list Dictation");

  // Both composers offer the download once, show the final pass, and let Send wait for it.
  for (const [name, source] of [["thread", remoteViews], ["new chat", quickChat]]) {
    assert.match(source, /MobileDictationModelStore\.shared\.shouldOfferDownload \{\s*isOfferingDictationModel = true/,
      `${name} composer should offer the speech model from the microphone button`);
    assert.match(source, /\.mobileDictationDownloadOffer\(isPresented: \$isOfferingDictationModel\) \{\s*startDictation\(\)/,
      `${name} composer should start dictation after either answer`);
    assert.match(source, /if voiceTranscriber\.isFinalizing \{[\s\S]{0,160}ProgressView\(\)/,
      `${name} composer should show the final pass`);
    assert.match(source, /if voiceTranscriber\.isRecording \|\| voiceTranscriber\.isFinalizing \{\s*finishDictationAndSend/,
      `${name} composer's Send should wait for the final pass`);
  }
  console.log("iOS on-device dictation contract tests passed");
}

// celorga:// links from other apps, Safari, or a chat reply open the chat or
// note they name, including on a cold launch.
{
  const infoPlist = readFileSync(resolve("apps/ios/Org2Mobile/Org2Mobile/Info.plist"), "utf8");
  assert.match(infoPlist, /<key>CFBundleURLSchemes<\/key>\s*<array>\s*<string>celorga<\/string>/);
  const project = readFileSync(resolve("apps/ios/Org2Mobile/Org2Mobile.xcodeproj/project.pbxproj"), "utf8");
  assert.match(project, /MobileCelorgaURL\.swift in Sources \*\/,/, "The app target compiles the URL parser");
  assert.match(appSource, /\.onOpenURL \{ url in[\s\S]{0,200}MobileCelorgaURLInbox\.receive\(url\)/);
  assert.match(workspaceTabs, /\.onAppear \{[\s\S]*openPendingCelorgaURL\(\)/, "A cold-launch link opens once the tabs appear");
  assert.match(workspaceTabs, /\.org2CelorgaURLPending[\s\S]{0,80}openPendingCelorgaURL\(\)/);
  assert.match(workspaceTabs, /MobileCelorgaURL\.threadID\(target\) \{\s*show\(\.thread\(threadID\)\)\s*\} else \{\s*show\(\.document\(\.link\(target\)\)\)/);
  assert.match(remoteViews, /case \.link\(let target\):[\s\S]{0,300}target: target/, "A link destination resolves its Org target");
  assert.match(remoteViews, /url\.host == "open-thread"[\s\S]{0,500}\.org2OpenRemoteThread/, "Chat links in documents open the chat");
  console.log("iOS celorga:// link routing contract tests passed");
}
