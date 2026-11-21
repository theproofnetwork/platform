## F-001 Login with institution email

Any institution domain from a list of allowed domains can log-in on the platform.


1. **Removed domains.** If a domain is taken off the institution list, can existing accounts at that domain still log in?
   Yes. Only new sign-ups from that domain are blocked, so nobody loses their positions.
2. **Lost institution address.** People who graduate or change jobs can no longer receive login codes and are locked out?
   Handled by admins for now.


### Acceptence criteria
- **Subdomains (F-001-AC1).** Should `student.uni-example.de` count as `uni-example.de`?
   Yes, since many universities give students a subdomain address.
- **`+tag` addresses (F-001-AC2).** Should `alice+1@uni.de` and `alice@uni.de` be the same account?
   Yes, otherwise one mailbox can open unlimited accounts.
- **Access requests (F-001-AC3).** Link to an access request page for people without a supported address.
- 
