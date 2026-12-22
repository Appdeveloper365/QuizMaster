#!/usr/bin/env ruby
# patch-ios-scenes.rb — add UIScene lifecycle support to a freshly generated
# Capacitor iOS project. Required because Xcode 26+ SDKs enforce scene
# lifecycle adoption: apps built with them that lack a UIApplicationSceneManifest
# are terminated at launch (EXC_BREAKPOINT in
# ___UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption).
#
# What it does (all steps idempotent):
#   1. Info.plist  — inserts UIApplicationSceneManifest (single scene,
#                    storyboard "Main", delegate $(PRODUCT_MODULE_NAME).SceneDelegate).
#                    UISceneStoryboardFile makes UIKit mount the storyboard's
#                    initial VC (CAPBridgeViewController) exactly like the
#                    legacy main-storyboard behavior.
#   2. SceneDelegate.swift — creates a minimal UIWindowSceneDelegate.
#   3. AppDelegate.swift   — drops the unused `var window`, adds the standard
#                    scene-session configuration methods.
#   4. project.pbxproj — registers SceneDelegate.swift in the App target's
#                    Sources phase (via the xcodeproj gem, ships with CocoaPods).
#
# Usage: ruby scripts/patch-ios-scenes.rb ios/App
require 'xcodeproj'

app_dir = ARGV[0] or abort("usage: patch-ios-scenes.rb <path-to-ios/App>")
app_dir = File.expand_path(app_dir)
plist_path = File.join(app_dir, "App", "Info.plist")
delegate_path = File.join(app_dir, "App", "AppDelegate.swift")
scene_path = File.join(app_dir, "App", "SceneDelegate.swift")
pbx_path = File.join(app_dir, "App.xcodeproj", "project.pbxproj")

# --- 1. Info.plist -----------------------------------------------------------
plist = File.read(plist_path)
if plist.include?("UIApplicationSceneManifest")
  puts "Info.plist: scene manifest already present"
else
  manifest = <<~XML
\t<key>UIApplicationSceneManifest</key>
\t<dict>
\t\t<key>UIApplicationSupportsMultipleScenes</key>
\t\t<false/>
\t\t<key>UISceneConfigurations</key>
\t\t<dict>
\t\t\t<key>UIWindowSceneSessionRoleApplication</key>
\t\t\t<array>
\t\t\t\t<dict>
\t\t\t\t\t<key>UISceneConfigurationName</key>
\t\t\t\t\t<string>Default Configuration</string>
\t\t\t\t\t<key>UISceneDelegateClassName</key>
\t\t\t\t\t<string>$(PRODUCT_MODULE_NAME).SceneDelegate</string>
\t\t\t\t\t<key>UISceneStoryboardFile</key>
\t\t\t\t\t<string>Main</string>
\t\t\t\t</dict>
\t\t\t</array>
\t\t</dict>
\t</dict>
  XML
  # Insert before the top-level closing </dict> (the one right before </plist>).
  patched = plist.sub(/(\n*<\/dict>\s*<\/plist>)/, "\n" + manifest + "\\1")
  abort("Info.plist: could not find insertion point") if patched == plist
  File.write(plist_path, patched)
  puts "Info.plist: added UIApplicationSceneManifest"
end

# --- 2. SceneDelegate.swift ---------------------------------------------------
if File.exist?(scene_path)
  puts "SceneDelegate.swift: already exists"
else
  File.write(scene_path, <<~SWIFT)
    import UIKit

    // Minimal scene delegate. The scene manifest points at storyboard "Main",
    // so UIKit creates the window and mounts CAPBridgeViewController itself —
    // this class only needs to exist for the manifest's delegate class name.
    class SceneDelegate: UIResponder, UIWindowSceneDelegate {
        var window: UIWindow?
    }
  SWIFT
  puts "SceneDelegate.swift: created"
end

# --- 3. AppDelegate.swift -----------------------------------------------------
delegate = File.read(delegate_path)
changed = false
if delegate.include?("var window: UIWindow?")
  delegate = delegate.sub(/\n?[ \t]*var window: UIWindow\?\n/, "\n")
  changed = true
  puts "AppDelegate.swift: removed unused window property"
end
unless delegate.include?("configurationForConnecting")
  marker = "    func application(_ app: UIApplication, open url: URL"
  abort("AppDelegate.swift: unexpected shape (no open-url method)") unless delegate.include?(marker)
  scene_methods = <<~SWIFT
      // MARK: UISceneSession Lifecycle

      func application(_ application: UIApplication, configurationForConnecting connectingSceneSession: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
          return UISceneConfiguration(name: "Default Configuration", sessionRole: connectingSceneSession.role)
      }

      func application(_ application: UIApplication, didDiscardSceneSessions sceneSessions: Set<UISceneSession>) {
      }

  SWIFT
  delegate = delegate.sub(marker, scene_methods + marker)
  changed = true
  puts "AppDelegate.swift: added scene-session methods"
end
File.write(delegate_path, delegate) if changed

# --- 4. Register SceneDelegate.swift in the App target ------------------------
# NOTE: Xcodeproj::Project.open expects the .xcodeproj *directory* (it appends
# project.pbxproj itself).
project = Xcodeproj::Project.open(File.join(app_dir, "App.xcodeproj"))
target = project.targets.find { |t| t.name == "App" } or abort("App target not found")
already = project.files.any? { |f| f.path&.end_with?("SceneDelegate.swift") }
if already
  puts "project.pbxproj: SceneDelegate.swift already registered"
else
  anchor = project.files.find { |f| f.path&.end_with?("AppDelegate.swift") } or
    abort("AppDelegate.swift not found in project — unexpected layout")
  group = anchor.parent
  ref = group.new_reference("SceneDelegate.swift")
  target.add_file_references([ref])
  project.save
  puts "project.pbxproj: registered SceneDelegate.swift in App target"
end

puts "Scene lifecycle patch complete."