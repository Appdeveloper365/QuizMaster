#!/usr/bin/env ruby
# patch-ios-signing.rb — set manual App Store signing on the App target only.
#
# Why a script instead of xcodebuild flags: passing
# PROVISIONING_PROFILE_SPECIFIER on the command line applies it to EVERY
# target, and the CocoaPods targets reject it ("Capacitor does not support
# provisioning profiles"). Setting it in the project file keeps it scoped to
# the App target.
#
# Idempotent. Usage: ruby scripts/patch-ios-signing.rb ios/App <team-id> <profile-name>
require 'xcodeproj'

APP_DIR = ARGV[0] or abort('usage: patch-ios-signing.rb <ios/App> <teamId> <profileName>')
TEAM_ID = ARGV[1] or abort('missing team id')
PROFILE = ARGV[2] or abort('missing provisioning profile name')

project = Xcodeproj::Project.open(File.join(APP_DIR, 'App.xcodeproj'))
target = project.targets.find { |t| t.name == 'App' } or abort('App target not found')

target.build_configurations.each do |config|
  config.build_settings['DEVELOPMENT_TEAM'] = TEAM_ID
  config.build_settings['CODE_SIGN_STYLE'] = 'Manual'
  config.build_settings['CODE_SIGN_IDENTITY'] = 'Apple Distribution'
  config.build_settings['PROVISIONING_PROFILE_SPECIFIER'] = PROFILE
  # Frameworks embedded in the app are signed with the same identity but need
  # no profile of their own.
  config.build_settings['PROVISIONING_PROFILE'] = ''
end

project.save
puts "patch-ios-signing: App target signed manually (team #{TEAM_ID}, profile #{PROFILE})"