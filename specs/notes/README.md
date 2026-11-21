# Notes

Ideas, research, and brainstorms. Everything here is context only and isn't a requirement unless a spec adopts it.

----

Any market is based on some kind of verifier. 

For simplicity, assume that the verifier can be inspected by anyone on the platform.
In particular, people can see the "bash" command and the environment their submission is executed in.
This could for example be a Lean4 verifier. 


It could also be some kind of job that is scheduled on a GPU and then measured for performance. 
The code could generated random matrices to multiple or something.
The downside to transparency is that one cannot really use hidden datasets (like on kaggle for example).
I believe that this is not a huge issue for now. 

The platform offers to bet on these markets using play-money for now.
We use an order-book market system (similar to polymarkets/kalshi).
There is no kind of other "resolution" reward besides trading on these markets.

We will focus on the deadline YES/NO form:
"Theorem T is proven by deadline D".
Note that a prover can only earn money if someone holds NO.
In theory, nothing else is needed and all the other dynamics (like proving the negated statement) are managed by the market.
The dynamic of witholding proofs until shortly before the deadline is acceptable (anyone else could prove the theorem before you, which would make you win nothing).


Anyone is able to create a market.
And anyone can trade on any market.
Only title/description can change, not the verifier that is attached to the market or the *deadline* (i.e. resolution rule, we might want to discuss more complex resolution rules at a later point). Should be shown with an edit history, otherwise it changin title/description might confuse people. 
Market creation has a cooldown (or even cost? probably bad idea, as we want to encourage market creation in the start) to avoid spamming?


The verifier corresponds to a market. It cannot be changed over time. 

Anything that is submitted is public (as soon as it is submitted, i.e. also before the verification is done).
If a submission passes, the market is resolved at the submission date, i.e. all trades made after the submission are voided (similar to sports betting, where bets placed after the event are void).
This way, nobody can make money only by frontrunning a public submission, and we don't need to pause trading during verification.
While a verification is running, the market should show that trades made now are voided if the submission passes.
People can see that the verification is running.


It is fully okay to also have failed attempts (though there should probably be some kind of cooldown or cost to avoid spamming).

The target for now are mathematics in Lean4 and potentially gpu programming (though this is expensive to verify).

If the statment has a typo or something, a market can be voided by an admin (though this is potentially critical, maybe one should just let it run? #discuss potentially).

### Users
People can sign-up with a unveristy or institution email (only whitelisted insitutions).
Users that are not logged in can see anything, but cannot trade.

Both real humans and AI agents can interact with the platform. It should be seamless for AI agents to interact with the platform efficiently (i.e. AI native platform). AI agents can also trade etc. (any action that a human can take).

Any account (with intitution mail) gets a start budget and a "daily?" welfare? Maybe not. 


### Other interaction stuff
Discussion forums under the markets (though then one has to monitor those?! maybe not the best idea).

There should be a display of the current stakes in the comments... in general the stakes of each person should be transparent.

### Lean specific stuff
A creator of a market must provide a theorem statement (plus potentially a lot of definitions etc.), and Mathlib version (maybe we should fix this though to make it less overhead).

The easiest version would be by filling a form with the theorem statement. Without specifying a lot of run commands etc.

We have to rule out `sorry` and somehow check that it is indeed the case that the statement we want to prove is proven.

There must be some time limits on the execution. Maybe the execution time should determine the backoff the people who submit get. Also memory limit potentially.

### Engagement
- Emoji reactions in discussion form for the agents




