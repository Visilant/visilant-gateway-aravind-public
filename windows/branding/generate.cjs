#!/usr/bin/env node
// Makes the installer's images from the gateway's logo SVGs (src/presentation/ui). The output is
// committed, so building the installer on Windows needs no image tools. Run it again after a
// logo changes:
//
//   node windows/branding/generate.cjs        (from gateway/, Node 22, needs npm and the internet once)
//
// It installs the pinned SVG renderer below into a temporary folder the first time.
//
//   visilant.ico          setup .exe, uninstaller, Apps & Features entry and the Gateway Setup
//                         desktop shortcut: 16, 24, 32, 48, 64 and 256 pixels.
//   wizard-<w>x<h>.png    welcome and finish side panel (WizardImageFile), one per DPI scale.
//   wizard-small-<n>.png  top-right image on the other pages (WizardSmallImageFile).
'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const RENDERER = '@resvg/resvg-js@2.6.2';
const HERE = __dirname;
const UI = path.join(HERE, '..', '..', 'src', 'presentation', 'ui');

// The sizes Inno Setup 6.7 recommends per Windows display scale (100, 125, 150, 200, 250%).
const WIZARD_SIZES = [
    [202, 386],
    [269, 515],
    [336, 643],
    [430, 824],
    [534, 1022],
];
const SMALL_SIZES = [58, 77, 97, 124, 159];
const ICON_SIZES = [16, 24, 32, 48, 64, 256];

const PRIMARY = '#3B69DB';
const PRIMARY_DARK = '#2F56B8';

function loadRenderer() {
    const cache = path.join(
        os.tmpdir(),
        'visilant-branding-' + RENDERER.replace(/[^a-z0-9.]+/gi, '-'),
    );
    const modules = path.join(cache, 'node_modules');
    if (!fs.existsSync(path.join(modules, '@resvg', 'resvg-js'))) {
        fs.mkdirSync(cache, { recursive: true });
        execFileSync(
            'npm',
            ['install', '--prefix', cache, '--no-save', '--no-audit', '--no-fund', RENDERER],
            {
                stdio: 'inherit',
                shell: process.platform === 'win32',
            },
        );
    }
    return require(path.join(modules, '@resvg', 'resvg-js'));
}

/** The inner markup and viewBox of an SVG file. */
function readSvg(name) {
    const text = fs.readFileSync(path.join(UI, name), 'utf8');
    const viewBox = /viewBox="([^"]+)"/.exec(text)[1].split(/\s+/).map(Number);
    const inner = text.replace(/^[\s\S]*?<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '');
    return { viewBox, inner };
}

/** `svg` placed with its top-left at (x, y), scaled to `width`. */
function place(svg, x, y, width) {
    const [, , w] = svg.viewBox;
    return `<g transform="translate(${x} ${y}) scale(${width / w})">${svg.inner}</g>`;
}

function render(Resvg, markup, width, height) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${markup}</svg>`;
    return new Resvg(svg, {
        fitTo: { mode: 'original' },
        font: { loadSystemFonts: false },
    }).render();
}

// The side panel: the wizard's blue, the white wordmark a third of the way down, and a large
// faint mark (the wordmark runs off the edge) at the bottom. Drawn in a 164x314 box (Inno's aspect ratio) and scaled.
function wizardMarkup(full, width, height) {
    const s = width / 164;
    const wordmark = 124 * s;
    const glyph = 210 * s;
    return [
        `<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">` +
            `<stop offset="0" stop-color="${PRIMARY}"/><stop offset="1" stop-color="${PRIMARY_DARK}"/></linearGradient></defs>`,
        `<rect width="${width}" height="${height}" fill="url(#bg)"/>`,
        `<g opacity="0.08">${place(full, width - glyph * 0.62, height - glyph * 0.62, glyph * (123 / 36))}</g>`,
        place(full, (width - wordmark) / 2, height * 0.3, wordmark),
    ].join('');
}

// The mark (a rounded blue square) with a little transparent margin.
function markMarkup(mark, size, margin) {
    const inset = Math.round(size * margin);
    return place(mark, inset, inset, size - 2 * inset);
}

// A .ico: 32-bit BMP entries below 256 pixels (every Windows tool reads them), PNG at 256.
function ico(images) {
    const header = Buffer.alloc(6 + 16 * images.length);
    header.writeUInt16LE(0, 0);
    header.writeUInt16LE(1, 2);
    header.writeUInt16LE(images.length, 4);
    const bodies = [];
    let offset = header.length;
    images.forEach(({ size, image }, i) => {
        const body = size >= 256 ? image.asPng() : dib(size, image.pixels);
        const entry = 6 + 16 * i;
        header.writeUInt8(size >= 256 ? 0 : size, entry);
        header.writeUInt8(size >= 256 ? 0 : size, entry + 1);
        header.writeUInt16LE(1, entry + 4); // colour planes
        header.writeUInt16LE(32, entry + 6); // bits per pixel
        header.writeUInt32LE(body.length, entry + 8);
        header.writeUInt32LE(offset, entry + 12);
        bodies.push(body);
        offset += body.length;
    });
    return Buffer.concat([header, ...bodies]);
}

// BITMAPINFOHEADER, bottom-up BGRA rows, then an all-zero AND mask (the alpha channel decides).
function dib(size, rgba) {
    const info = Buffer.alloc(40);
    info.writeUInt32LE(40, 0);
    info.writeInt32LE(size, 4);
    info.writeInt32LE(size * 2, 8); // colour rows plus mask rows
    info.writeUInt16LE(1, 12);
    info.writeUInt16LE(32, 14);
    info.writeUInt32LE(size * size * 4, 20);
    const pixels = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y++)
        for (let x = 0; x < size; x++) {
            const from = (y * size + x) * 4;
            const to = ((size - 1 - y) * size + x) * 4;
            pixels[to] = rgba[from + 2];
            pixels[to + 1] = rgba[from + 1];
            pixels[to + 2] = rgba[from];
            pixels[to + 3] = rgba[from + 3];
        }
    const maskRow = Math.ceil(size / 32) * 4;
    return Buffer.concat([info, pixels, Buffer.alloc(maskRow * size)]);
}

function main() {
    const { Resvg } = loadRenderer();
    const full = readSvg('logo-full.svg');
    const mark = readSvg('logo-mark.svg');
    for (const file of fs.readdirSync(HERE))
        if (/\.(png|ico)$/.test(file)) fs.rmSync(path.join(HERE, file));

    const write = (file, data) => {
        fs.writeFileSync(path.join(HERE, file), data);
        console.log(`${file} (${data.length} bytes)`);
    };
    for (const [w, h] of WIZARD_SIZES)
        write(`wizard-${w}x${h}.png`, render(Resvg, wizardMarkup(full, w, h), w, h).asPng());
    for (const n of SMALL_SIZES)
        write(`wizard-small-${n}.png`, render(Resvg, markMarkup(mark, n, 0.06), n, n).asPng());
    // Icons fill their box; Windows draws them without a margin of their own.
    const icons = ICON_SIZES.map(size => ({
        size,
        image: render(Resvg, markMarkup(mark, size, 0), size, size),
    }));
    write('visilant.ico', ico(icons));
}

main();
