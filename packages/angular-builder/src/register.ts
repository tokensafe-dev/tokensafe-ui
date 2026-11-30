/**
 * Builder registration entry. Kept separate from `index.ts` so the bridge and
 * middleware can be unit-tested without `@angular-devkit/architect` installed.
 */
import { createBuilder } from '@angular-devkit/architect';
import { devServerBuilder } from './index.js';

export default createBuilder(devServerBuilder as never);
