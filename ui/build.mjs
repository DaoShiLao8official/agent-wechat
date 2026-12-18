import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const distDir = path.join(__dirname, 'dist');
fs.mkdirSync(distDir, { recursive: true });

const jsResult = await esbuild.build({
  entryPoints: [path.join(__dirname, 'app.js')],
  bundle: true,
  write: false,
  format: 'iife',
  target: ['es2020'],
  minify: true,
});

const jsCode = jsResult.outputFiles[0].text;

// Inline KaTeX CSS with base64 woff2 fonts so the single-file MCP App works 100% offline under strict CSP
const katexDistDir = path.join(__dirname, '..', 'node_modules', 'katex', 'dist');
let katexCss = fs.readFileSync(path.join(katexDistDir, 'katex.min.css'), 'utf8');
katexCss = katexCss.replace(
  /src:url\(fonts\/([^)]+\.woff2)\)\s*format\("woff2"\)(?:,url\(fonts\/[^)]+\)\s*format\("[^"]+"\))*/g,
  (_, fontFile) => {
    const fontPath = path.join(katexDistDir, 'fonts', fontFile);
    const b64 = fs.readFileSync(fontPath).toString('base64');
    return `src:url(data:font/woff2;base64,${b64}) format("woff2")`;
  },
);

const cssCode = `${katexCss}\n${fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf8')}`;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Agent Group Chat</title>
  <style>${cssCode}</style>
</head>
<body>
  <div id="root"></div>
  <script>${jsCode.replace(/<\/script>/gi, '<\\/script>')}</script>
</body>
</html>
`;

fs.writeFileSync(path.join(distDir, 'app.html'), html, 'utf8');
console.log('Built ui/dist/app.html (' + Buffer.byteLength(html, 'utf8') + ' bytes)');
