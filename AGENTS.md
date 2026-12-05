# Project rules

Start with `README.md`; commands and invariants for the code are in `platform/AGENTS.md`.

- **Decisions:** record each significant choice (stack, design) and its reason in `platform/ARCHITECTURE.md` or `platform/BACKEND.md`. Don't replace an earlier choice without asking.
- **Issues and pull requests:** work goes through issues in `theproofnetwork/proofexchange.org`, shown on the [project board](https://github.com/orgs/theproofnetwork/projects/1): In Progress when you start, Done when you finish, assigned to whoever is working on it.
  - **Look before you create.** Before opening an issue or a pull request, search the open and the recently closed issues and pull requests for the same topic or a nearby one. If one already covers or touches what you are doing, work on it or add to it (a comment, a checklist item, an edit to its text) instead of opening another. A closed one may say why something was decided against.
  - Open a new issue only when nothing fits, and write it like the existing ones.
  - Link related issues and pull requests to each other. When your change affects another issue or pull request, say so there.
  - Fewer, fuller threads beat many small ones. Don't leave clutter behind.
  - Need someone's input? Assign them.
  - Requesting a rewiew on a PR changing UI? Add screenshots of the changes.
  - A pull request that changes what people see adds a line to `platform/CHANGELOG.md`, in plain words for people who use the site: under the newest date, or as a new date at the top. A line a person writes by hand starts with `> **From the team:**`; a draft generated from pull requests does not. A team line is optional; never add a placeholder for one.
- **Public repository:** no planning notes or security findings here. They go to the private `theproofnetwork/proofexchange-notes`, an unfixed vulnerability as an issue there.
- **Releases:** never create a release tag (`vX.Y.Z`) or a GitHub release without asking the user first. After a big pull request (a new feature, a change users will notice, a migration), ask the user whether it should be released. Don't tag on your own, and don't read a merge as a yes.
- Never commit secrets. Treat all user input as untrusted.
