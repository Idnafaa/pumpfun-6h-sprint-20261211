// Grader entrypoint (`node /bot/main.ts`): wire the second-chance
// burst-ladder strategy to the kit's vendored replay shim. All logic
// is in strategy.ts; vendor/makefun-bot.ts is the kit SDK, copied verbatim.

import { runBot } from './vendor/makefun-bot.ts';
import { makeBot, TUNED } from './strategy.ts';

await runBot(makeBot(TUNED));
