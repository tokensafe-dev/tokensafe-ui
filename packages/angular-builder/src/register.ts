/**
 * Builder registration entry. Kept separate from `index.ts` so the bridge and
 * middleware can be unit-tested without `@angular-devkit/architect` installed.
 */
import { createBuilder } from '@angular-devkit/architect';
import type { Builder } from '@angular-devkit/architect';
import { devServerBuilder } from './index.js';

// TS2742: the inferred builder type names a transitive @angular-devkit/core path
// (pnpm's isolated node_modules), which the DTS emit cannot reference portably and
// a consumer could not resolve. The named Builder type is the portable form: it is
// resolved inside architect's own declarations, and architect is a peer dependency.
export default createBuilder(devServerBuilder as never) as Builder;
