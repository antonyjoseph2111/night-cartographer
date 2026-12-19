# AGENTS.md

Rules for any agent (or human) working in this repository.

- **TypeScript only.** All source lives in `src/` and targets Node 22.
- **Small pure functions.** Keep logic in small, pure, side-effect-free functions. Push I/O (LLM, Tirion, Omega, git, network) to thin boundaries that can be faked in tests.
- **A test for every change.** Every change ships with a test that covers it. Run `npm run test:coverage` before committing.
- **Never commit secrets.** No API keys, tokens or credentials in code, config, fixtures or commit messages. Add new variables to `.env.example` with an empty value.
- **Never read or print `.env`.** Do not open, cat, grep, log or otherwise display the contents of `.env`.
