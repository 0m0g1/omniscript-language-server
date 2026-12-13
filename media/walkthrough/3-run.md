# Run, build and build-and-run

Above `function main` there is a row of actions:

- **Run (JIT)**: compile and start right away.
- **Build**: write a native executable next to the source.
- **Build and run**: build it, then start the executable.

The row is configurable. Set `omniscript.codeLensActions` to choose which actions appear, or turn the whole row off with `omniscript.codeLens`.
