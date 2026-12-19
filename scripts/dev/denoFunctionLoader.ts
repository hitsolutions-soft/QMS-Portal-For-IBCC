/**
 * Runs Supabase Edge Function entry files (written for Deno) inside the local Node stack.
 *
 * - Maps `npm:pkg@version` imports to the package installed in node_modules.
 * - Provides the two Deno globals the functions use: `Deno.env.get` and `Deno.serve`.
 *   `Deno.serve(handler)` is captured so the shim can route requests to the real handler.
 *
 * Local development only.
 */
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

type Handler = (request: Request) => Response | Promise<Response>;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('npm:')) {
      const match = /^(@[^/]+\/[^@]+|[^@]+)(?:@.*)?$/.exec(specifier.slice(4));
      return nextResolve(match ? match[1] : specifier.slice(4), context);
    }
    return nextResolve(specifier, context);
  },
});

let captured: Handler | null = null;

export function installDenoGlobals(env: Record<string, string>) {
  (globalThis as unknown as { Deno: unknown }).Deno = {
    env: { get: (key: string) => env[key] },
    serve: (handler: Handler) => {
      captured = handler;
      return { finished: Promise.resolve(), shutdown: async () => {} };
    },
  };
}

export async function loadDenoFunction(entryPath: string): Promise<Handler> {
  captured = null;
  await import(pathToFileURL(entryPath).href);
  if (!captured) throw new Error(`${entryPath} did not call Deno.serve()`);
  return captured;
}
