// Entry point for Neon Functions (npm run build:neon bundles this into dist/index.mjs).
import PAGE from './lib/page.gen.mjs';
import { makeHandler } from './lib/core.mjs';

export default makeHandler(PAGE);
