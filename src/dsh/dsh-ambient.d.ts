/**
 * Minimal ambient type declarations for DeepSeek Harness (DSH) peerDependencies.
 * Mirrors the exact runtime contracts of @deepseek-ai/dsh@0.2.1-rc.5 so this
 * package typechecks cleanly standalone without bundling DSH internals.
 */

declare module '@deepseek-ai/schemastery' {
  export interface SchemaNode<T = unknown> {
    default(value: T): SchemaNode<T>;
    required(): SchemaNode<T>;
    min(value: number): SchemaNode<T>;
    max(value: number): SchemaNode<T>;
    step(value: number): SchemaNode<T>;
    description(text: string): SchemaNode<T>;
  }
  export interface Schemastery {
    string(): SchemaNode<string>;
    number(): SchemaNode<number>;
    boolean(): SchemaNode<boolean>;
    object<S extends Record<string, SchemaNode<any>>>(
      dict: S,
    ): SchemaNode<{ [K in keyof S]?: S[K] extends SchemaNode<infer U> ? U : unknown }>;
  }
  const z: Schemastery;
  export default z;
}

declare module '@deepseek-ai/dsh-tools' {
  export interface DefineToolOptionsLike {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
    readonly output: {
      readonly schema: Record<string, unknown>;
      render(args: any, value: any): Array<{ type: 'text'; text: string }>;
    };
    isConcurrencySafe?(args: any): boolean;
    execute(args: any, exec: any): Promise<any>;
    presentCall?(args: any): {
      card: 'generic';
      title: string;
      kind?: string;
      rawInput?: unknown;
    } | undefined;
  }
  export function defineTool(options: DefineToolOptionsLike): unknown;
}

declare module '@deepseek-ai/dsh-llm' {
  export interface TextBlock {
    type: 'text';
    text: string;
  }
  export interface ContentBlock {
    type: string;
    text?: string;
  }
  export interface UserMessage {
    readonly id: string;
    readonly role: 'user';
    readonly content: readonly ContentBlock[];
    readonly source: { readonly kind: string; readonly [key: string]: unknown };
  }
  export function createUserMessage(input: {
    content: readonly ContentBlock[];
    source: { readonly kind: string; readonly [key: string]: unknown };
  }): UserMessage;
  export class BlockAssembler {
    push(chunk: unknown): void;
    blocks(): ContentBlock[];
    readonly finish: { kind: string; failure?: { message: string; code: string } };
  }
}
