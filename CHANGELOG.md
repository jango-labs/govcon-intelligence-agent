# Changelog

## [Unreleased]

**Breaking: the repository now holds the full Federal Intelligence Hub**, replacing the smaller standalone edition (1.0.0-rc.1).
- Adds pipeline discovery with keyword management, research screens, Ask Intelligence, watchlists and briefings.
- Storage is Postgres 17 instead of SQLite. There is no migration from the earlier edition.
- GovWin IQ is a standard source; G2X and the G2X/OSAI email feeds are optional and configured separately.
- Removed: demo mode, sample data, CSV and plugin connectors, the optional hosted-LLM providers, Docker files.

- README: operational maturity corrected. The author's private deployment has produced the daily report every day since 2026-10-21 and is in business use; the public edition is a sanitized standalone edition and remains a release candidate.

## 1.0.0-rc.1: release candidate

- First published release.
- CI: pull-request checks on Ubuntu and Windows; the macOS workflow runs on demand (hosted macOS runners are not available to the organisation).
- Security scan: the private word list is read from a repository secret, and hits are reported by position only so logs cannot reveal it.
- README: how AI is used, development approach, related projects, maturity.
- Grouped dependency updates; repository rulesets protect `main` and release tags.

## 0.9.0: unreleased (release candidate)
Initial public distribution: SQLite storage; SAM.gov, USAspending, GSA forecast, GAO, CSV and plugin connectors; six-factor scoring; 7-sheet report; deterministic + optional-LLM Q&A; local web UI; guided setup, demo mode, scheduler helpers.
