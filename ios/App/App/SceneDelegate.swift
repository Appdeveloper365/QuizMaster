import UIKit

// Minimal scene delegate. The scene manifest points at storyboard "Main",
// so UIKit creates the window and mounts CAPBridgeViewController itself —
// this class only needs to exist for the manifest's delegate class name.
class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
}
