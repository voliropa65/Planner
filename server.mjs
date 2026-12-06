// Entry point for Neon Functions (npm run build:neon bundles this into dist/index.mjs).
import PAGE from './page.gen.mjs';
import { makeHandler } from './app.mjs';

export default makeHandler(PAGE);
