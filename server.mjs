// Entry point for Neon Functions: page.html is bundled in as text by esbuild (npm run build:neon).
import PAGE from './page.html';
import { makeHandler } from './app.mjs';

export default makeHandler(PAGE);
