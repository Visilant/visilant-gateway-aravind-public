// Builds certificate-tool.cjs: the gateway's certificate code (src/certificate/tool.ts) as one
// file for the bundled node.exe, with the Visilant root inside it. The installer runs it before
// any program file is installed, so it cannot load anything from node_modules.
//
//   node windows/build-certificate-tool.cjs <output file>
const path = require('path');
const { readFileSync } = require('fs');
const { X509Certificate, createHash } = require('crypto');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const output = process.argv[2];
if (!output) {
    console.error('Usage: node windows/build-certificate-tool.cjs <output file>');
    process.exit(2);
}
const pem = readFileSync(path.join(root, 'tls', 'visilant-root.pem'), 'utf8');
// The tool checks the root against its pinned fingerprint at start; fail the build instead.
const pinned = /VISILANT_ROOT_SHA256\s*=\s*'([0-9a-f]{64})'/.exec(
    readFileSync(path.join(root, 'src', 'certificate', 'root.ts'), 'utf8'),
)[1];
const actual = createHash('sha256').update(new X509Certificate(pem).raw).digest('hex');
if (actual !== pinned) {
    console.error(
        `tls/visilant-root.pem (${actual}) does not match VISILANT_ROOT_SHA256 (${pinned}).`,
    );
    process.exit(1);
}
esbuild
    .build({
        entryPoints: [path.join(root, 'src', 'certificate', 'tool.ts')],
        outfile: path.resolve(output),
        bundle: true,
        platform: 'node',
        target: 'node22',
        format: 'cjs',
        minify: false,
        sourcemap: false,
        legalComments: 'eof',
        define: { __VISILANT_ROOT_PEM__: JSON.stringify(pem) },
        logLevel: 'warning',
    })
    .catch(() => process.exit(1));
