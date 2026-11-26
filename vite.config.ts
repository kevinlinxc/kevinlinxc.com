import tailwindcss from '@tailwindcss/postcss';
import vinext from 'vinext';
import { defineConfig, type Plugin } from 'vite';

// Browsers resolve *.localhost to loopback, so the dev server binds to
// 127.0.0.1 and is browsed at this name (Vite allows .localhost hosts).
const DEV_HOSTNAME = 'kevinlinxc.localhost';

function devHostname(): Plugin {
  return {
    name: 'dev-hostname',
    apply: 'serve',
    configureServer(server) {
      const printUrls = server.printUrls.bind(server);
      server.printUrls = () => {
        const local = server.resolvedUrls?.local[0];
        if (server.resolvedUrls && local) {
          const url = new URL(local);
          url.hostname = DEV_HOSTNAME;
          server.resolvedUrls.local = [url.href];
        }
        printUrls();
      };
    },
  };
}

// Static export: Wrangler serves dist/client without a server adapter.
export default defineConfig({
  css: { postcss: { plugins: [tailwindcss()] } },
  server: {
    host: '127.0.0.1',
    port: 3000,
    strictPort: true,
    allowedHosts: [DEV_HOSTNAME],
    watch: { usePolling: true },
  },
  plugins: [vinext(), devHostname()],
});
