import { defineConfig } from 'tsup';

export default defineConfig({
  entry: [
    'src/index.ts',
    'src/observer.ts',
    'src/oumv.ts',
    'src/react.ts',
    'src/react-client.ts',
    'src/contracts.ts',
    'src/vue.ts',
    'src/solid.ts',
    'src/patcher.ts',
    'src/testing.ts',
    'src/vite.ts',
    'src/next.ts',
    'src/mcp.ts',
    'src/angular-builder.ts',
    'src/angular-builder-register.ts',
    'src/cli.ts',
  ],
  format: ['cjs', 'esm'],
  dts: {
    resolve: true,
  },
  clean: true,
  sourcemap: false,
  noExternal: [
    /^@tokensafe-ui\//,
    '@tokensafe-ui/core',
    '@tokensafe-ui/observer',
    '@tokensafe-ui/oumv',
    '@tokensafe-ui/oumv/contracts',
    '@tokensafe-ui/oumv/react-client',
    '@tokensafe-ui/patcher',
    '@tokensafe-ui/mcp',
    '@tokensafe-ui/vite',
  ],
  external: [
    // Optional Angular peers: the builder is one subpath, React/Vue users install neither.
    '@angular-devkit/architect',
    '@angular/build',
    'zod',
    '@babel/parser',
    '@babel/traverse',
    '@babel/types',
    '@babel/generator',
    '@modelcontextprotocol/sdk',
    'vite',
    'typescript',
  ],
  esbuildOptions(options) {
    options.external = [
      ...(options.external || []),
      'typescript',
      'zod',
      'vite',
      '@modelcontextprotocol/sdk',
      '@angular-devkit/architect',
      '@angular/build',
    ];
  },
});

