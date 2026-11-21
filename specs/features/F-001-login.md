# F-001: Login with institution email

## Purpose
Only people at allowed institutions (universities, research institutes, companies) can trade, so that accounts are hard to mass-create and each person gets one starting budget. Visitors who aren't logged in can still see everything.

## How it works

1. The visitor clicks "Log in" and enters their email address.
2. The address is normalized (see [Email normalization](#email-normalization)).
3. If an account with that normalized address exists, a login code is sent, even if the domain was later removed from the list.
4. If no account exists and the domain is allowed, a login code is sent and the account is created once the code is entered.
5. If no account exists and the domain isn't allowed, nothing is sent. The page says the institution isn't supported yet and links to the access request page.
6. The person enters the code. If it's correct, they're logged in and taken back to the page they started from.
7. On first login, the person picks a display name before continuing (the emails are hidden from a profile, i.e. every user only has a pseudonym, they can decide to display their institution though).

### Email normalization
Two addresses that reach the same mailbox are one account.
- Comparison ignores upper and lower case.
- Anything after a `+` in the local part is removed: `alice+1@uni.de` = `alice@uni.de`.
- The address the person typed is kept for sending emails. The normalized form is used only to find the account.

### Allowed domains
- Admins maintain a list of allowed domains.
- A domain on the list also allows all of its subdomains: `uni-example.de` allows `student.uni-example.de`.
- Only registrable domains can be added, never a public suffix such as `ac.uk`, `edu`, or `edu.au`.
- Removing a domain blocks new sign-ups only. Existing accounts at that domain keep logging in.
- Only admsin can add domains. We start with a hand-picked list.

### Agents
Platform rule: everything a user can do can be done by an agent. Agents can't read an inbox, so they authenticate with tokens instead of login codes, or through the MCP server, where the person logs in once in the browser ([F-002](F-002-agents.md)).
- A logged-in person can create, name, list, and revoke API tokens.
- The token value is shown once, when it's created. The platform stores only a hash of it.
- A request with a valid token can do everything the person can do in the browser. Though an one can limit the amount of money an API key is able to trade with.
- An agent is part of the humans account. The user can see the profit of the trades that went through the API keys though.


## Acceptance criteria
- **F-001-AC1:** Entering an address at an allowed domain with no existing account sends a login code to that address
- **F-001-AC2:** An address at a subdomain of an allowed domain (`x@student.uni-example.de` when `uni-example.de` is allowed) is accepted like the domain itself.
- **F-001-AC3:** Entering an address at a domain that isn't allowed, with no existing account, sends no email and shows a link to the access request page.
- **F-001-AC4:** An existing account whose domain was removed from the list can still log in. A new sign-up at that domain is rejected as in AC3.
- **F-001-AC5:** An existing account and a new sign-up show the same confirmation message after the email is entered.
- **F-001-AC6:** Login codes can't be guessed by trial and error: after repeated wrong entries, the person has to request a new code.
- **F-001-AC7:** A login code works only once and only for a short time.
- **F-001-AC9:** A login lasts 30 days. After that, the person has to log in again.
- **F-001-AC10:** After logging out, the person is no longer logged in on that device.
- **F-001-AC12:** `alice+1@uni.de` and `alice@uni.de` log into the same account.
- **F-001-AC13:** On first login, the person must choose a display name before reaching any other page.
- **F-001-AC14:** A logged-in person can create an API token. The token is shown exactly once, and requests carrying it act as that person.
- **F-001-AC15:** A revoked token is rejected on the next request.
- **F-001-AC16:** Visitors who aren't logged in can view pages but get a prompt to log in when they try an action that needs an account.
- **F-001-AC17:** Adding a public suffix (such as `ac.uk`) to the allowed domains list is rejected.


## Out of scope
- Passwords, social login (Google, GitHub), and single sign-on through institutions. 
- Account deletion (maybe enable already?). **DISCUSS**

