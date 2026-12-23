#!/usr/bin/env ruby
# patch-ba-plugin.rb — wire the Background Assets plugin into the iOS app.
#
# 1. Adds App/BackgroundAssetsPlugin.swift to the App target's compile sources
#    (the file is copied there by scripts/ios-sync.sh from
#    plugins/quizmaster-background-assets/ios/Sources/).
# 2. Sets the Background Assets Info.plist keys so the system knows the app
#    uses Apple-hosted managed asset packs.
#
# Idempotent — safe to run on every sync. Usage: ruby scripts/patch-ba-plugin.rb ios/App
require 'xcodeproj'
require 'rexml/document'

APP_DIR = ARGV[0] or abort('usage: patch-ba-plugin.rb <path-to-ios/App>')
SWIFT_NAME = 'BackgroundAssetsPlugin.swift'
SWIFT_PATH = File.join(APP_DIR, 'App', SWIFT_NAME)
PLIST_PATH = File.join(APP_DIR, 'App', 'Info.plist')

abort("missing #{SWIFT_PATH} — run scripts/ios-sync.sh (it copies the plugin source)") unless File.exist?(SWIFT_PATH)

project = Xcodeproj::Project.open(File.join(APP_DIR, 'App.xcodeproj'))
target = project.targets.find { |t| t.name == 'App' } or abort('App target not found')

# ── 1. Add the Swift source to the App target (once) ──
group = project.main_group.find_subpath('App', true)
ref = group.files.find { |f| f.path&.end_with?(SWIFT_NAME) }
ref ||= group.new_reference(SWIFT_NAME)
unless target.source_build_phase.files_references.include?(ref)
  target.source_build_phase.add_file_reference(ref)
  puts "patch-ba-plugin: added #{SWIFT_NAME} to App target"
else
  puts "patch-ba-plugin: #{SWIFT_NAME} already in App target"
end

# ── 1b. Point the Main storyboard at QMBridgeViewController ──
# Pack files are served same-origin (/_ba-models/) because WebLLM rejects
# non-http(s) custom schemes. Serving them uses Capacitor's router() hook via
# a CAPBridgeViewController subclass (QMBridgeViewController, defined in the
# plugin's Swift source) — NOT a URL-scheme-handler swap, which WebKit forbids
# once Capacitor has registered its own handler for the app scheme (that
# raises NSInvalidArgumentException and crashes the app at launch). The scene
# manifest mounts the storyboard's initial VC, so repointing its class is the
# whole wiring. Idempotent plain-text edit — never re-serialize the XML.
storyboard_path = File.join(APP_DIR, 'App', 'Base.lproj', 'Main.storyboard')
if File.exist?(storyboard_path)
  sb = File.read(storyboard_path)
  if sb.include?('customClass="QMBridgeViewController"')
    puts 'patch-ba-plugin: storyboard already points at QMBridgeViewController'
  elsif sb.include?('customClass="CAPBridgeViewController"')
    patched = sb.sub('customClass="CAPBridgeViewController"', 'customClass="QMBridgeViewController"')
    # The VC lives in the App target's module. NOTE: build settings like
    # $(PRODUCT_MODULE_NAME) are NOT expanded in compiled storyboards — the
    # literal string ends up in the class name and instantiation fails (black
    # screen). Use the concrete module name ("App").
    patched = patched.sub('customModule="Capacitor"', 'customModule="App"')
    File.write(storyboard_path, patched)
    puts 'patch-ba-plugin: storyboard now uses QMBridgeViewController'
  else
    puts 'patch-ba-plugin: WARNING — storyboard has no CAPBridgeViewController to repoint'
  end
else
  puts 'patch-ba-plugin: WARNING — Main.storyboard not found'
end

# ── 1c. Register the plugin in capacitor.config.json's packageClassList ──
# Capacitor's auto-registration (CapacitorBridge.registerPlugins) only loads
# classes listed there — without this entry every BackgroundAssets call
# rejects with "not implemented" and the pack download never starts.
# Idempotent plain-text edit; never re-serialize the JSON.
config_path = File.join(APP_DIR, 'App', 'capacitor.config.json')
if File.exist?(config_path)
  cfg = File.read(config_path)
  if cfg.include?('"BackgroundAssetsPlugin"')
    puts 'patch-ba-plugin: capacitor.config.json already lists BackgroundAssetsPlugin'
  elsif (m = cfg.match(/"packageClassList"\s*:\s*\[/))
    patched = cfg.sub(m[0]) { "#{m[0]}\n\t\t\"BackgroundAssetsPlugin\"," }
    File.write(config_path, patched)
    puts 'patch-ba-plugin: added BackgroundAssetsPlugin to packageClassList'
  else
    # No packageClassList yet — insert one after the "ios" block's closing brace.
    patched = cfg.sub(/\n\}\s*\z/) { ",\n\t\"packageClassList\": [\n\t\t\"BackgroundAssetsPlugin\"\n\t]\n}\n" }
    File.write(config_path, patched)
    puts 'patch-ba-plugin: created packageClassList with BackgroundAssetsPlugin'
  end
else
  puts 'patch-ba-plugin: WARNING — capacitor.config.json not found'
end

# ── 2. Info.plist: managed asset pack keys ──
# Plain string insertion — REXML/CFPropertyList re-serialization mangles the
# whitespace of every key/value in this plist.
content = File.read(PLIST_PATH)
additions = []
# ITSAppUsesNonExemptEncryption = NO — the app only uses standard HTTPS/TLS
# (WebLLM downloads), which is exempt. Without this key every upload stalls
# on "Missing Compliance" in TestFlight.
keys = { 'BAHasManagedAssetPacks' => 'true', 'BAUsesAppleHosting' => 'true',
         'ITSAppUsesNonExemptEncryption' => 'false' }
keys.each do |key, value|
  next if content.match?(%r{<key>#{key}</key>\s*<#{value}\s*/>})
  additions << "  <key>#{key}</key>\n  <#{value}/>"
end
unless additions.empty?
  content = content.sub(%r{</dict>\s*</plist>\z}m) { "#{additions.join("\n")}\n</dict>\n</plist>" }
  File.write(PLIST_PATH, content)
  puts 'patch-ba-plugin: set Info.plist keys'
else
  puts 'patch-ba-plugin: Info.plist keys already set'
end

project.save
puts 'patch-ba-plugin: done'