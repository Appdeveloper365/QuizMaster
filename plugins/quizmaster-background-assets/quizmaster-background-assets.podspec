# quizmaster-background-assets
# Capacitor plugin for Apple Background Assets — download and serve WebLLM
# model packs. NOTE: the app integrates the plugin by compiling
# ios/Sources/BackgroundAssetsPlugin.swift directly into the App target
# (scripts/patch-ba-plugin.rb); this podspec exists for optional CocoaPods
# consumers and must stay in sync with the Swift source.

Pod::Spec.new do |s|
  s.name             = 'QuizMasterBackgroundAssets'
  s.version          = '1.0.0'
  s.summary          = 'Background Assets integration for QuizMaster'
  s.description      = 'Downloads WebLLM model packs via Apple Background Assets and serves their files to the Capacitor WebView through a ba-models:// URL scheme.'
  s.authors          = 'QuizMaster Team'
  s.homepage         = 'https://github.com/appdeveloper365/quizmaster'
  s.source           = { :git => 'https://github.com/appdeveloper365/quizmaster', :tag => s.version.to_s }
  s.ios.deployment_target = '15.0'
  s.source_files     = 'ios/Sources/**/*.swift'
  s.frameworks       = 'BackgroundAssets', 'WebKit'
  s.dependency       'Capacitor', '~> 7.0'
  s.license          = { :type => 'MIT' }
end