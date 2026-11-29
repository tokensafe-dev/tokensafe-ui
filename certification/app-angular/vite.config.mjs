import { defineConfig } from 'vite';
import angular from '@analogjs/vite-plugin-angular';
import { tokensafeUi } from '../../packages/vite/dist/index.js';

// The zero-footprint integration under test: one plugin line, nothing in src/.
// The Angular plugin must stay first in the array; tokensafeUi is `enforce: 'pre'`
// so its bridge injection still runs ahead of the app transform.
export default defineConfig({
  resolve: { mainFields: ['module'] },
  plugins: [
    angular(),
    tokensafeUi({ framework: 'angular', readOnly: process.env.OUMV_CERT_READ_ONLY === '1' }),
  ],
});
