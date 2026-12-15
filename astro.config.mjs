import { defineConfig } from 'astro/config';
import vue from '@astrojs/vue';
import tailwindcss from '@tailwindcss/vite';
import basicSsl from '@vitejs/plugin-basic-ssl';
import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// After a build, write dist/sw.js from src/sw.js with every built file listed, so the app works offline.
const offline = {
  name: 'offline-sw',
  hooks: {
    'astro:build:done': ({ dir }) => {
      const root = fileURLToPath(dir);
      const files = readdirSync(root, { recursive: true })
        .map((f) => f.replaceAll('\\', '/'))
        .filter((f) => f !== 'sw.js' && f !== 'CNAME' && statSync(root + f).isFile()); // CNAME: GitHub Pages config, not a page
      const hash = createHash('sha1');
      for (const f of files) hash.update(f).update(readFileSync(root + f));
      const urls = files.map((f) => '/' + f.replace(/(^|\/)index\.html$/, '$1')); // scan/index.html -> /scan/
      const sw = readFileSync('src/sw.js', 'utf8')
        .replace('__VERSION__', hash.digest('hex').slice(0, 10))
        .replace('__FILES__', JSON.stringify(urls));
      writeFileSync(root + 'sw.js', sw);
    },
  },
};

// basicSsl: self-signed HTTPS in dev, because phones only allow the camera over HTTPS.
export default defineConfig({
  integrations: [vue(), offline],
  vite: { plugins: [tailwindcss(), basicSsl()] },
});
