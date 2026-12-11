// Pump.fun paper sprint entry. The grader runs `node main.ts`; strategy lives in strategy.ts,
// the SDK shim is vendored byte for byte from the kit.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
