# Contributing

Thanks for helping. Please:

1. Open an issue before large changes.
2. `npm install && npm test && npm run typecheck && npm run scan:secrets` (tests need Postgres, see README); all must pass.
3. Vendor connectors use the user's own subscription. Never commit vendor data, licensed newsletter content or scraped material.
4. Tests and fixtures must be **synthetic**. Never commit real keys, real company data, exported reports or database files.
5. Preserve honesty rules: never present an estimate as a verified fact; every link/date needs its kind/basis.
6. Scoring changes need a docs update and tests.

Style: TypeScript with `.ts` import extensions, no build step, minimal dependencies. By contributing you agree your work is licensed under the MIT License.
