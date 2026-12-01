// يبني ملف www/app.js من مجلد src وينسخ ملفات الخط العربي
import { build } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';

mkdirSync('www/fonts', { recursive: true });
for (const w of ['400', '500', '700', '800']) {
  copyFileSync(
    `node_modules/@fontsource/tajawal/files/tajawal-arabic-${w}-normal.woff2`,
    `www/fonts/tajawal-${w}.woff2`
  );
}

await build({
  entryPoints: ['src/app.js'],
  bundle: true,
  minify: true,
  sourcemap: false,
  format: 'esm',
  target: ['es2020', 'chrome89', 'safari15'],
  outfile: 'www/app.js',
  logLevel: 'info',
});
