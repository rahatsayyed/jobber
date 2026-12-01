# user-data.example

This folder holds synthetic templates. Your real files live in the untracked `user-data/` folder, which is git-ignored and never committed.

Run `npm run user-data -- init` to copy these templates into `user-data/`, then fill them in.

| File | Purpose |
| --- | --- |
| `resume.json` | The base resume the agent tailors for each job. The agent never edits it. |
| `easy-apply-answers.json` | Your answers to common screening questions. |
| `fact-gate.json` | Facts you confirm, which the fact checker may allow, plus phrases to block or warn on. |
| `languages.json` | The languages you speak, used by the language gate. |
| `profile.json` | Roles, locations, remote preference, salary floors and targets per currency, notice period and work authorization (written by the setup wizard). The optional `north_star` section holds your target role archetypes, culture criteria, dealbreakers and comp expectations for the match score (see `docs/matching.md`); empty comp means unknown. |
| `account.json` | Your LinkedIn plan: `free`, `premium` or `unknown` (the default). Optional: a missing or invalid file means `unknown`. |
| `reply-facts.json` | Plain facts (CTC, notice period, location, relocation, availability, work authorization) the agent may use to answer simple email replies when `EMAIL_AUTO_REPLY=true`. Nothing is answered while `confirmed` is false. See `docs/email-auto-reply.md`. |

Preference config (what to hunt for and where). Each file is read from `user-data/` when it exists and from the neutral template in this folder otherwise (`userConfigPath` in `src/lib/userData.ts`):

| File | Purpose |
| --- | --- |
| `linkedin-discovery.json` | Named LinkedIn job and hiring-post searches (`jobs[]`, `posts[]`). |
| `naukri-discovery.json` | Named Naukri searches (at most four). |
| `wellfound-discovery.json` | Named Wellfound searches; planned only once the Wellfound login exists. |
| `target-regions.json` | Your home region, target regions, on-site cities, `remote` and `remote_anywhere`. |
| `role-families.json` | The role gate: allowed and borderline title families, deny words, pay-model phrases. |
| `portals.json` | Company boards to scan, aggregator switches, and the title and location filters. |
| `portals-seed.json` | Candidate company names for `npm run portals:discover -- --seed`. |

`profile.json` also takes optional `hunt_role` and `hunt_location` (the role and location sent to the API job sources).

The setup skill (plan 7B) asks for your resume and a few questions and writes these files for you.
