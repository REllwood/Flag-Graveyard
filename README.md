<div align="center">

# Flag Graveyard

**Find feature flags whose experiment ended but whose code paths never left.**

[![License: MIT](https://img.shields.io/badge/license-MIT-2f6f4e?style=flat-square)](LICENSE)
![Node 22+](https://img.shields.io/badge/node-%3E%3D22-43853d?style=flat-square&logo=node.js&logoColor=white)
![Zero dependencies](https://img.shields.io/badge/dependencies-0-555?style=flat-square)

</div>

Every feature flag starts as a short experiment. Plenty are still in the code a year later, fully rolled out, guarding a branch nobody wants to touch. Flag Graveyard compares what your flag provider says with what your code still references, and writes an inventory of retirement candidates with the evidence for each.

## What it does

- Imports a snapshot of your flags in a neutral JSON format
- Scans JavaScript and TypeScript for flag calls and component props
- Ignores flag-like text inside comments and strings
- Lists dynamic lookups it could not resolve, instead of guessing
- Writes a Markdown inventory for review, and never changes your code or your provider

## Quick start

Requires Node.js 22 or newer. No `npm install` needed.

```sh
git clone https://github.com/REllwood/Flag-Graveyard.git
cd Flag-Graveyard
npm start
```

That scans the included example. To scan your own code:

```sh
node src/cli.mjs scan examples/provider-snapshot.json path/to/your/src --format=markdown
```

`examples/provider-snapshot.json` shows the snapshot format.

## Status

v0.1 is a narrow, readable scanner, not a full syntax-tree parser. Next up are read-only adapters for flag providers' APIs, more languages and pull-request checks.

## Development

```sh
npm test        # scanner and analysis tests
npm run check   # tests plus syntax checks
```

## License

[MIT](LICENSE)
