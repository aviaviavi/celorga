// swift-tools-version: 6.0
import PackageDescription

// Runs the iOS app's dictation engine on an Apple silicon Mac. See
// test/test-ios-dictation-model.mjs. The FluidAudio version must match the
// iOS project's pin; test/test-ios-mobile-navigation.mjs checks that.
let package = Package(
  name: "ios-dictation-probe",
  platforms: [.macOS(.v14)],
  dependencies: [
    .package(url: "https://github.com/FluidInference/FluidAudio.git", exact: "0.18.7")
  ],
  targets: [
    .executableTarget(
      name: "probe",
      dependencies: [.product(name: "FluidAudio", package: "FluidAudio")],
      path: "Sources/probe"
    )
  ]
)
