#!/usr/bin/env python3
"""patch-ba-extension.py — idempotently adds the Background Assets downloader
extension target (BackgroundDownload.appex) to ios/App/App.xcodeproj.

Why: Apple-hosted managed asset packs REQUIRE a downloader extension plus a
shared App Group (BAAppGroupID in the app's Info.plist). Without them the
BackgroundAssets framework traps (EXC_BREAKPOINT) at AssetPackManager init on
real devices — verified via TestFlight crash reports on 2026-12-23.

The template source is Xcode's "Background Download Extension" (Apple-Hosted,
Managed) template; the Swift handler lives in ios/App/BackgroundDownload/.

Run:  python3 scripts/patch-ba-extension.py ios/App
"""
import re
import sys

APP_DIR = sys.argv[1] if len(sys.argv) > 1 else "ios/App"
PBX = f"{APP_DIR}/App.xcodeproj/project.pbxproj"

# Fixed object ids (24 hex chars, valid pbxproj identifiers).
TGT = "BA1E00000000000000000001"  # PBXNativeTarget
PROD = "BA1E00000000000000000002"  # BackgroundDownload.appex fileRef
SRC = "BA1E00000000000000000003"  # ext Sources phase
FRM = "BA1E00000000000000000004"  # ext Frameworks phase
RES = "BA1E00000000000000000005"  # ext Resources phase
CFL = "BA1E00000000000000000006"  # ext XCConfigurationList
CFGD = "BA1E00000000000000000007"  # ext Debug config
CFGR = "BA1E00000000000000000008"  # ext Release config
GRP = "BA1E00000000000000000009"  # BackgroundDownload PBXGroup
HND = "BA1E0000000000000000000A"  # BackgroundDownloadHandler.swift fileRef
HDB = "BA1E0000000000000000000B"  # handler buildFile
EXTINFO = "BA1E0000000000000000000C"  # ext Info.plist fileRef
EXENT = "BA1E0000000000000000000D"  # ext entitlements fileRef
APENT = "BA1E00000000000000000010"  # App.entitlements fileRef
EMB = "BA1E0000000000000000000E"  # Embed App Extensions phase (app target)
EMBB = "BA1E0000000000000000000F"  # appex buildFile in Embed phase

PROFILE_APP = "App Store Connect - QuizMaster"
PROFILE_EXT = "App Store Connect - QuizMaster - Downloader"

src = open(PBX).read()
orig = src

if TGT in src:
    print("patch-ba-extension: already applied, nothing to do")
    sys.exit(0)


def insert_before(marker, block):
    global src
    assert marker in src, f"marker not found: {marker}"
    src = src.replace(marker, block + marker, 1)


def insert_after(marker, block):
    global src
    assert marker in src, f"marker not found: {marker}"
    src = src.replace(marker, marker + block, 1)


# 1. PBXBuildFile entries
insert_before(
    "/* End PBXBuildFile section */",
    f"""\t\t{HDB} /* BackgroundDownloadHandler.swift in Sources */ = {{isa = PBXBuildFile; fileRef = {HND} /* BackgroundDownloadHandler.swift */; }};
""",
)

# 2. PBXFileReference entries
insert_before(
    "/* End PBXFileReference section */",
    f"""\t\t{PROD} /* BackgroundDownload.appex */ = {{isa = PBXFileReference; explicitFileType = "wrapper.app-extension"; includeInIndex = 0; path = BackgroundDownload.appex; sourceTree = BUILT_PRODUCTS_DIR; }};
\t\t{HND} /* BackgroundDownloadHandler.swift */ = {{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = BackgroundDownloadHandler.swift; sourceTree = "<group>"; }};
\t\t{EXTINFO} /* Info.plist */ = {{isa = PBXFileReference; lastKnownFileType = text.plist.xml; path = Info.plist; sourceTree = "<group>"; }};
\t\t{EXENT} /* BackgroundDownload.entitlements */ = {{isa = PBXFileReference; lastKnownFileType = text.plist.entitlements; path = BackgroundDownload.entitlements; sourceTree = "<group>"; }};
\t\t{APENT} /* App.entitlements */ = {{isa = PBXFileReference; lastKnownFileType = text.plist.entitlements; path = App.entitlements; sourceTree = "<group>"; }};
""",
)

# 3. (Embedding is done by a run-script phase below, not a copy phase:
# Apple's upload validation requires EXAppExtensionAttributes extensions in
# the bundle's Extensions/ directory, and Xcode's GUI template wires that
# automatically — a script phase reproduces it for script-managed projects.)

# 4a. BackgroundDownload group
insert_before(
    "/* End PBXGroup section */",
    f"""\t\t{GRP} /* BackgroundDownload */ = {{
\t\t\tisa = PBXGroup;
\t\t\tchildren = (
\t\t\t\t{HND} /* BackgroundDownloadHandler.swift */,
\t\t\t\t{EXTINFO} /* Info.plist */,
\t\t\t\t{EXENT} /* BackgroundDownload.entitlements */,
\t\t\t);
\t\t\tpath = BackgroundDownload;
\t\t\tsourceTree = "<group>";
\t\t}};
""",
)
# 4b. main group children
insert_after(
    "\t\t\t\t504EC3061FED79650016851F /* App */,\n",
    f"\t\t\t\t{GRP} /* BackgroundDownload */,\n",
)
# 4c. Products group children
insert_after(
    "\t\t\t\t504EC3041FED79650016851F /* App.app */,\n",
    f"\t\t\t\t{PROD} /* BackgroundDownload.appex */,\n",
)
# 4d. App group children (App.entitlements)
insert_after(
    "\t\t\t\tF1741903FFB26A9936D9CBC4 /* BackgroundAssetsPlugin.swift */,\n",
    f"\t\t\t\t{APENT} /* App.entitlements */,\n",
)

# 5. Extension Frameworks phase (empty) — appended inside Frameworks section
insert_before(
    "/* End PBXFrameworksBuildPhase section */",
    f"""\t\t{FRM} /* Frameworks */ = {{
\t\t\tisa = PBXFrameworksBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
""",
)

# 6. Extension native target
insert_before(
    "/* End PBXNativeTarget section */",
    f"""\t\t{TGT} /* BackgroundDownload */ = {{
\t\t\tisa = PBXNativeTarget;
\t\t\tbuildConfigurationList = {CFL} /* Build configuration list for PBXNativeTarget "BackgroundDownload" */;
\t\t\tbuildPhases = (
\t\t\t\t{SRC} /* Sources */,
\t\t\t\t{FRM} /* Frameworks */,
\t\t\t\t{RES} /* Resources */,
\t\t\t);
\t\t\tbuildRules = (
\t\t\t);
\t\t\tdependencies = (
\t\t\t);
\t\t\tname = BackgroundDownload;
\t\t\tproductName = BackgroundDownload;
\t\t\tproductReference = {PROD} /* BackgroundDownload.appex */;
\t\t\tproductType = "com.apple.product-type.app-extension";
\t\t}};
""",
)

# 7a. Project targets list
insert_after(
    "\t\t\t\t504EC3031FED79650016851F /* App */,\n",
    f"\t\t\t\t{TGT} /* BackgroundDownload */,\n",
)
# 7b. TargetAttributes
insert_after(
    "\t\t\t\tTargetAttributes = {\n",
    f"""\t\t\t\t\t{TGT} = {{
\t\t\t\t\t\tCreatedOnToolsVersion = 26.0;
\t\t\t\t\t\tProvisioningStyle = Manual;
\t\t\t\t\t}};
""",
)

# 8. Extension Resources phase (empty)
insert_before(
    "/* End PBXResourcesBuildPhase section */",
    f"""\t\t{RES} /* Resources */ = {{
\t\t\tisa = PBXResourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
""",
)

# 9. Extension Sources phase
insert_before(
    "/* End PBXSourcesBuildPhase section */",
    f"""\t\t{SRC} /* Sources */ = {{
\t\t\tisa = PBXSourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
\t\t\t\t{HDB} /* BackgroundDownloadHandler.swift in Sources */,
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t}};
""",
)

# The embed script as a real multi-line string; pbxproj quoted strings need
# C-style escaping (backslash, quote, newline, tab) — build it programmatically
# so the escapes can never be mangled by hand.
EMBED_SCRIPT = (
    "set -e\n"
    'SRC="${BUILT_PRODUCTS_DIR}/BackgroundDownload.appex"\n'
    'DST_DIR="${TARGET_BUILD_DIR}/${CONTENTS_FOLDER_PATH}/Extensions"\n'
    'if [ -e "${SRC}" ]; then\n'
    '\tmkdir -p \"${DST_DIR}\"\n'
    '\trm -rf \"${DST_DIR}/BackgroundDownload.appex\"\n'
    '\tditto \"${SRC}\" \"${DST_DIR}/BackgroundDownload.appex\"\n'
    "fi\n"
)
EMBED_SCRIPT_ESCAPED = (
    EMBED_SCRIPT.replace("\\", "\\\\")
    .replace('"', '\\"')
    .replace("\n", "\\n")
    .replace("\t", "\\t")
)

# 10. App target: script phase that copies the (already-signed) appex into
# the bundle's Extensions/ directory — where Apple requires EXAppExtension-
# Attributes extensions to live (PlugIns/ is rejected at upload).
insert_after(
    "\t\t\t\t9592DBEFFC6D2A0C8D5DEB22 /* [CP] Embed Pods Frameworks */,\n",
    f"\t\t\t\tBA1E00000000000000000011 /* Embed Background Assets Downloader */,\n",
)
insert_before(
    "/* End PBXShellScriptBuildPhase section */",
    '\t\tBA1E00000000000000000011 /* Embed Background Assets Downloader */ = {\n'
    '\t\t\tisa = PBXShellScriptBuildPhase;\n'
    '\t\t\tbuildActionMask = 2147483647;\n'
    '\t\t\tfiles = (\n'
    '\t\t\t);\n'
    '\t\t\tinputPaths = (\n'
    '\t\t\t);\n'
    '\t\t\tname = "Embed Background Assets Downloader";\n'
    '\t\t\toutputPaths = (\n'
    '\t\t\t);\n'
    '\t\t\trunOnlyForDeploymentPostprocessing = 0;\n'
    '\t\t\tshellPath = /bin/sh;\n'
    '\t\t\tshellScript = "' + EMBED_SCRIPT_ESCAPED + '";\n'
    '\t\t\tshowEnvVarsInLog = 0;\n'
    '\t\t};\n',
)

# 10b. App target depends on the extension target (builds it first)
insert_before(
    "/* Begin PBXNativeTarget section */",
    "/* Begin PBXContainerItemProxy section */\n"
    "\t\tBA1E00000000000000000012 /* PBXContainerItemProxy */ = {\n"
    "\t\t\tisa = PBXContainerItemProxy;\n"
    "\t\t\tcontainerPortal = 504EC2FC1FED79650016851F /* Project object */;\n"
    "\t\t\tproxyType = 1;\n"
    "\t\t\tremoteGlobalIDString = BA1E00000000000000000001;\n"
    "\t\t\tremoteInfo = BackgroundDownload;\n"
    "\t\t};\n"
    "/* End PBXContainerItemProxy section */\n\n",
)
insert_after(
    "/* End PBXNativeTarget section */\n",
    "/* Begin PBXTargetDependency section */\n"
    "\t\tBA1E00000000000000000013 /* PBXTargetDependency */ = {\n"
    "\t\t\tisa = PBXTargetDependency;\n"
    "\t\t\ttarget = BA1E00000000000000000001 /* BackgroundDownload */;\n"
    "\t\t\ttargetProxy = BA1E00000000000000000012 /* PBXContainerItemProxy */;\n"
    "\t\t};\n"
    "/* End PBXTargetDependency section */\n",
)
insert_after(
    "\t\t\tbuildRules = (\n\t\t\t);\n\t\t\tdependencies = (\n\t\t\t);\n\t\t\tname = App;\n".replace("\n", "\n"),
    "",
)
src = src.replace(
    "\t\t\tbuildRules = (\n\t\t\t);\n\t\t\tdependencies = (\n\t\t\t);\n\t\t\tname = App;",
    "\t\t\tbuildRules = (\n\t\t\t);\n\t\t\tdependencies = (\n\t\t\t\tBA1E00000000000000000013 /* PBXTargetDependency */,\n\t\t\t);\n\t\t\tname = App;",
)

# 11. Extension build configurations
ext_common = f"""\t\t{CFGD} /* Debug */ = {{
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {{
\t\t\t\tCODE_SIGN_ENTITLEMENTS = BackgroundDownload/BackgroundDownload.entitlements;
\t\t\t\tCODE_SIGN_IDENTITY = "Apple Distribution";
\t\t\t\tCODE_SIGN_STYLE = Manual;
\t\t\t\tCURRENT_PROJECT_VERSION = 15;
\t\t\t\tDEVELOPMENT_TEAM = 9JCLNAV3CR;
\t\t\t\tGCC_PREPROCESSOR_DEFINITIONS = (
\t\t\t\t\t"DEBUG=1",
\t\t\t\t\t"$(inherited)",
\t\t\t\t);
\t\t\t\tINFOPLIST_FILE = BackgroundDownload/Info.plist;
\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = 26.0;
\t\t\t\tLD_RUNPATH_SEARCH_PATHS = (
\t\t\t\t\t"$(inherited)",
\t\t\t\t\t"@executable_path/Frameworks",
\t\t\t\t\t"@executable_path/../../Frameworks",
\t\t\t\t);
\t\t\t\tMARKETING_VERSION = 1.0;
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com.appdeveloper365.quizmaster.backgrounddownload;
\t\t\t\tPRODUCT_NAME = "$(TARGET_NAME)";
\t\t\t\tPROVISIONING_PROFILE_SPECIFIER = "{PROFILE_EXT}";
\t\t\t\tSKIP_INSTALL = YES;
\t\t\t\tSWIFT_VERSION = 5.0;
\t\t\t\tTARGETED_DEVICE_FAMILY = "1,2";
\t\t\t}};
\t\t\tname = Debug;
\t\t}};
\t\t{CFGR} /* Release */ = {{
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {{
\t\t\t\tCODE_SIGN_ENTITLEMENTS = BackgroundDownload/BackgroundDownload.entitlements;
\t\t\t\tCODE_SIGN_IDENTITY = "Apple Distribution";
\t\t\t\tCODE_SIGN_STYLE = Manual;
\t\t\t\tCURRENT_PROJECT_VERSION = 15;
\t\t\t\tDEVELOPMENT_TEAM = 9JCLNAV3CR;
\t\t\t\tINFOPLIST_FILE = BackgroundDownload/Info.plist;
\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = 26.0;
\t\t\t\tLD_RUNPATH_SEARCH_PATHS = (
\t\t\t\t\t"$(inherited)",
\t\t\t\t\t"@executable_path/Frameworks",
\t\t\t\t\t"@executable_path/../../Frameworks",
\t\t\t\t);
\t\t\t\tMARKETING_VERSION = 1.0;
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com.appdeveloper365.quizmaster.backgrounddownload;
\t\t\t\tPRODUCT_NAME = "$(TARGET_NAME)";
\t\t\t\tPROVISIONING_PROFILE_SPECIFIER = "{PROFILE_EXT}";
\t\t\t\tSKIP_INSTALL = YES;
\t\t\t\tSWIFT_VERSION = 5.0;
\t\t\t\tTARGETED_DEVICE_FAMILY = "1,2";
\t\t\t}};
\t\t\tname = Release;
\t\t}};
"""
insert_before("/* End XCBuildConfiguration section */", ext_common)

# 12. Extension configuration list
insert_before(
    "/* End XCConfigurationList section */",
    f"""\t\t{CFL} /* Build configuration list for PBXNativeTarget "BackgroundDownload" */ = {{
\t\t\tisa = XCConfigurationList;
\t\t\tbuildConfigurations = (
\t\t\t\t{CFGD} /* Debug */,
\t\t\t\t{CFGR} /* Release */,
\t\t\t);
\t\t\tdefaultConfigurationIsVisible = 0;
\t\t\tdefaultConfigurationName = Release;
\t\t}};
""",
)

# 13. App target: entitlements + App Groups profile (both configs)
src = src.replace(
    "\t\t\t\tCODE_SIGN_STYLE = Manual;\n",
    "\t\t\t\tCODE_SIGN_ENTITLEMENTS = App/App.entitlements;\n"
    "\t\t\t\tCODE_SIGN_STYLE = Manual;\n",
)
# Only the two App-target configs carry PROVISIONING_PROFILE_SPECIFIER; the
# extension configs inserted above use their own specifier (different string),
# so a targeted replace is safe:
src = src.replace(
    '\t\t\t\tPROVISIONING_PROFILE_SPECIFIER = "App Store Connect - QuizMaster";',
    f'\t\t\t\tPROVISIONING_PROFILE_SPECIFIER = "{PROFILE_APP}";',
)

# 14. App Info.plist: BAAppGroupID (idempotent)
info = open(f"{APP_DIR}/App/Info.plist").read()
if "BAAppGroupID" not in info:
    # The Capacitor-generated Info.plist is single-line XML (no tabs/newlines).
    info = info.replace(
        "<key>BAHasManagedAssetPacks</key>",
        "<key>BAAppGroupID</key><string>group.com.appdeveloper365.quizmaster</string><key>BAHasManagedAssetPacks</key>",
        1,
    )
    open(f"{APP_DIR}/App/Info.plist", "w").write(info)
    print("patch-ba-extension: added BAAppGroupID to App/Info.plist")

open(PBX, "w").write(src)
print("patch-ba-extension: applied BackgroundDownload extension target to", PBX)