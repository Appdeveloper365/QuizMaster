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