import z, { type SchemaNode } from '@deepseek-ai/schemastery';
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import {
  applyEchoMemoryPlugin,
  type DshContextLike,
  type DshEchoMemoryConfig,
} from './plugin.ts';

/** Cordis plugin name for DeepSeek Harness loader diagnostics. */
export const name = 'echo-memory';

/**
 * Required Cordis host services.
 * Optional `llm` service is bound lazily via `ctx.inject(['llm'], ...)` inside
 * `apply()` so tools and pre-step recall never stall if LLM is absent, while
 * background extraction automatically activates whenever `ctx.llm` is available.
 */
export const inject = ['tools', 'systemPrompt', 'agents', 'sessions'];

/** Schemastery configuration schema validated by DSH loader. */
export const Config: SchemaNode<DshEchoMemoryConfig> = z.object({
  dataDir: z.string().description('Shared Echo Memory data directory (default: $ECHO_MEMORY_DIR or ~/.echo-memory).'),
  autoInject: z.boolean().default(true).description('Automatically recall and inject relevant memories on step 1 of each turn.'),
  autoExtract: z.boolean().default(true).description('Automatically extract and merge memories after completed turns using ctx.llm.'),
  maxInjectMemories: z.number().step(1).min(1).max(20).default(6),
  maxInjectChars: z.number().step(1).min(200).max(16000).default(2400),
  maxPinnedChars: z.number().step(1).min(200).max(8000).default(1200),
  minScore: z.number().min(0).max(1).default(0.18),
  extractTimeoutMs: z.number().step(1).min(1000).max(120000).default(30000),
  extractMaxOutputTokens: z.number().step(1).min(128).max(4096).default(900),
  extractProvider: z.string().description('Optional explicit LLM provider override for background extraction.'),
  extractModel: z.string().description('Optional explicit model ID override for background extraction.'),
});

/** Cordis plugin entrypoint loaded by DeepSeek Harness. */
export function apply(ctx: DshContextLike, config?: DshEchoMemoryConfig): void {
  applyEchoMemoryPlugin(ctx, config, {
    defineTool,
    createUserMessage,
    createBlockAssembler: () => new BlockAssembler(),
  });
}

export { applyEchoMemoryPlugin, resolveDshConfig, collectTurnMessages } from './plugin.ts';
export type { DshEchoMemoryConfig, DshContextLike } from './plugin.ts';
