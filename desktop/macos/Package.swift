// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "WindowCheck",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(name: "WindowCheck"),
        .testTarget(name: "WindowCheckTests", dependencies: ["WindowCheck"]),
    ]
)
