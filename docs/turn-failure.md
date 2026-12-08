# Turn failure and thread resume

The daemon owns a silent first response. It retries the same turn and tells observers with `turn_retrying`. The last miss is one `turn_failed` with `retryOwned: true`, `attempts`, and `code: "first_response_timeout"`. The error text still starts with `No model response within `.

The Hub does not submit that prompt again when `retryOwned` is set. `turn_retrying` only refreshes the idle deadline. It does not fail the run and it is not mirrored to the origin thread.

An older daemon omits `retryOwned` and fails on the first miss. For that daemon only, and only when the failure is a silent first response, the Hub submits the stored launch prompt once. A second `turn_failed` is final. The two sides never both retry the same miss.

A silent first-response `turn_failed` fails the execution with the daemon's error and posts the same notice as any other failed run. A `turn_failed` for any other reason only refreshes the idle deadline, so a later turn or the authenticated completion can still finish the run. The sentence is the catalog line. When the reason is not one of the catalogued codes, the daemon text is collapsed behind the existing details control (a Slack button, a Discord spoiler). Catalogued reasons stay a single sentence.

A person can continue by replying in the thread. The reply does not need to mention the bot. The Hub resumes only when all of these hold:

- the message is from a person (`fromBot` is not set, and the subtype is absent or `file_share`)
- the text is not blank
- the latest run for that conversation was accepted and is `failed` or `timed_out`
- that run's trigger still exists on the current configuration

A bot message, including the card this app posted, does not qualify. A thread whose latest run is still running does not open a second case. The reply is a normal accepted match for the same conversation key, so the existing continuation rules reopen the session or start a new execution.
