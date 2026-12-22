#!/usr/bin/env ruby
# patch-podfile.rb — force every CocoaPods target to the project's minimum
# deployment target. Xcode 27 dropped iOS 14 (supported range starts at 15.0),
# but the Capacitor podspecs still declare 14.0, and Capacitor's own
# assertDeploymentTarget only bumps *up to* 14.0. This hook forces 15.0.
#
# Usage: ruby scripts/patch-podfile.rb ios/App/Podfile   (idempotent)
path = ARGV[0] or abort("usage: patch-podfile.rb <Podfile>")
src = File.read(path)
if src.include?("FORCE_DEPLOYMENT_TARGET_15")
  puts "Podfile already patched (#{path})"
  exit 0
end
marker = "  assertDeploymentTarget(installer)"
abort("post_install block not found in #{path}") unless src.include?(marker)
patch = <<~RUBY
  # FORCE_DEPLOYMENT_TARGET_15 — Xcode 27 requires >= 15.0 for all targets.
  installer.pods_project.targets.each do |target|
    target.build_configurations.each do |config|
      config.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = '15.0'
    end
  end
RUBY
File.write(path, src.sub(marker, marker + "\n" + patch))
puts "Podfile patched: forcing IPHONEOS_DEPLOYMENT_TARGET 15.0 on all pod targets"