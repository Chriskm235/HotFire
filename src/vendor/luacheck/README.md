# luacheck (vendored)

The checker modules of [luacheck](https://github.com/lunarmodules/luacheck) 1.2.0, copied unchanged from
`src/luacheck/` of the v1.2.0 release, under its MIT licence ([LICENSE](LICENSE)). Only the modules the
checker loads are here; the command line, the cache, the config files and the file system are left out.

[src/hotfire/library/luacheck.ts](../../hotfire/library/luacheck.ts) loads them into a Lua 5.4 state of
their own (wasmoon) the first time a script is opened, and calls `luacheck.check_strings` for the
script editor's warnings.
