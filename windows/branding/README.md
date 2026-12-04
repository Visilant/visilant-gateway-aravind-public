# Installer branding

The installer's icon and wizard images, made from the gateway's logo
(`src/presentation/ui/logo-mark.svg` and `logo-full.svg`). They are committed, so building the
installer needs no image tools. After a logo changes, run this from `gateway/` with Node 22 and
commit the result:

```
node windows/branding/generate.cjs
```

It downloads its pinned SVG renderer once, and writes the same files every time.

| File | Used for |
|---|---|
| `visilant.ico` | The setup `.exe`, the uninstaller, the installed apps entry and the Gateway Setup desktop shortcut (16 to 256 pixels) |
| `wizard-<w>x<h>.png` | The side panel on the welcome and finish pages, one per display scaling (100 to 250%) |
| `wizard-small-<n>.png` | The image at the top right of the other pages |
