# QuizMaster — Browser Extension (Chrome & Edge)

Manifest V3 extension that wraps the hosted QuizMaster app
(https://appdeveloper365.github.io/QuizMaster-app/) in a **side panel**
or **popup**, so players can open the arena from the toolbar on any page.

> Home repo: https://github.com/Appdeveloper365/QuizMaster-app

> Works in **Microsoft Edge** and **Chrome** (both use the Side Panel API).
> Firefox does not support the Side Panel API — use the PWA version there.

## Layout

```
extension/
├── manifest.json     ← MV3 manifest (action + side_panel + background)
├── background.js     ← service worker: panel behavior, default URL
├── popup.html/js     ← toolbar popup: play buttons + settings
├── sidepanel.html/js ← side panel: loads the app in an iframe
├── panel.css         ← shared styling
└── icons/            ← 16, 32, 48, 128 px icons
```

## ⚙️ App URL

The extension defaults to your GitHub Pages app:
`https://appdeveloper365.github.io/QuizMaster-app/` (set in `background.js` →
`DEFAULT_APP_URL`). Users can override it from the popup's **Settings**, and
`host_permissions` in `manifest.json` is scoped to `appdeveloper365.github.io`
— widen it if you point the app at another domain.

## 🧪 Load it unpacked (testing)

**Chrome:** `chrome://extensions` → enable **Developer mode** → **Load unpacked** → select the `extension/` folder.

**Edge:** `edge://extensions` → enable **Developer mode** → **Load unpacked** → select the `extension/` folder.

Then click the AI Trivia toolbar icon — the side panel opens with your app.
Use the popup's checkbox to switch the icon click back to popup mode.

## 📦 Package for distribution

1. Zip the contents of `extension/` (manifest.json at the zip root):
   ```
   cd extension && zip -r ../ai-trivia-extension.zip . -x '.*' -x '__MACOSX/*'
   ```
2. **Chrome Web Store:** [Chrome Developer Dashboard](https://chrome.google.com/webstore/devconsole)
   ($5 one-time fee) → new item → upload the zip.
3. **Edge Add-ons:** [Partner Center](https://partner.microsoft.com/dashboard/microsoftedge/)
   (free) → upload the same zip.
4. For private/team distribution without stores, use Chrome's
   `--load-extension` flag or an enterprise policy (`ExtensionInstallForcelist`
   with a self-hosted CRX).

## ⚠️ Important: iframe embedding

The side panel loads your app inside an `<iframe>`. This only works if your
host does **not** block framing. Check your hosting headers:

- ❌ `X-Frame-Options: DENY` or `SAMEORIGIN` → blocks the panel
- ❌ `Content-Security-Policy: frame-ancestors 'self'` → blocks the panel
- ✅ No such headers, or `frame-ancestors https://your-domain.com`

Most static hosts (Netlify, Vercel, GitHub Pages, Cloudflare Pages) don't set
these by default, so it usually just works. If your host forces them, add:

```
Content-Security-Policy: frame-ancestors *;
```

(or restrict to the extension's ID once known). The side panel detects load
failures and shows a fallback message with an "open in tab" path.

## Notes

- The extension requests only `sidePanel` + `storage` permissions — minimal,
  which keeps store review fast.
- `host_permissions` is scoped to `https://appdeveloper365.github.io/*`;
  widen it (e.g. `https://*/*`) only if you allow arbitrary app URLs.
- The GitHub Pages site already ships a PWA (manifest + service worker in
  `dist/`), so the install-to-home-screen flow works independently of this
  extension — both can coexist.