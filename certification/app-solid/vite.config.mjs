import { defineConfig } from 'vite';
import solid from 'vite-plugin-solid';
import { tokensafeUi } from '../../packages/vite/dist/index.js';

// The zero-footprint integration under test: one plugin line, nothing in src/.
export default defineConfig({ plugins: [solid(), tokensafeUi({ framework: 'solid', readOnly: process.env.OUMV_CERT_READ_ONLY === '1' })] });
