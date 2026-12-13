# Point the extension at the engine

OmniScript programs run through the **Osengine** compiler. The extension looks for it in this order:

1. the `omniscript.enginePath` setting,
2. an environment variable,
3. your workspace (including `bin/<build>/Osengine`),
4. your `PATH`.

If it finds nothing, use **Select engine** and pick the `Osengine` executable (or the engine folder).

Once it is found, errors appear as you type and `Run` works.
