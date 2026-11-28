import { dotnetStack } from './dotnet/dotnet.js';
import { jvmStack } from './jvm/jvm.js';
import { nodeStack } from './node/node.js';
import type { StackAdapter } from './stack.js';

/** Every stack adapter this runtime has, by the id a repository's `stack` names. */
export const STACKS: Record<string, StackAdapter> = {
  [nodeStack.id]: nodeStack,
  [dotnetStack.id]: dotnetStack,
  [jvmStack.id]: jvmStack,
};
