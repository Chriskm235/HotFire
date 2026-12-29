/**
 * Real Lua 5.4, compiled to WebAssembly (wasmoon), for both pages: HotFire's failure detector
 * and the Game Master's simulator each make their own Lua states from here.
 */
import { LuaFactory, type LuaEngine } from 'wasmoon';
import WASM_URL from 'wasmoon/dist/glue.wasm?url';

let factory: LuaFactory | null = null;
/** Node (Vitest) reads the WebAssembly from the package; a page or a worker fetches it from where Vite put it. */
const inNode = typeof document === 'undefined' && !('WorkerGlobalScope' in globalThis) && typeof process !== 'undefined' && !!process.versions?.node;

export async function newLuaEngine(): Promise<LuaEngine> {
  factory ??= new LuaFactory(inNode ? undefined : WASM_URL);
  return factory.createEngine({ openStandardLibs: true, injectObjects: false, enableProxy: true, traceAllocations: false });
}
