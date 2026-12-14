# Proposal

## Why

The owner has to configure Voice Recorder Pro by hand, on their phone, with
an address that carries a shared secret. The address was given once, in a
message, and it is not anywhere they can get back to.

The settings screen is where the owner goes to look. It is behind their own
sign-in, and it already holds the credentials their own tools need — the
AssemblyAI key, the Resend key, the address their transcripts are sent to.
The upload address belongs there for the same reason: it is the one
credential the owner has to carry to another machine.

## What Changes

- **The upload address is shown at the top of the settings screen**, in
  full, with a button that copies it.
- **The secret is read from the environment, not from the database.** It is
  never stored, never saved, and never returned by any other response.
- **The screen says what the address is for**: point the recorder at it,
  share a recording, and it appears in the list within seconds.

**This is an exception, and it is deliberate.** The `api-credentials`
capability says the settings screen exposes only credentials the owner can
obtain in a browser, and no machine-to-machine secrets. The upload secret is
a machine-to-machine secret. It is the one exception: the owner cannot use
the recorder without it, the screen is behind their own sign-in, and the
value is already in their hands — it is the address they configured the
recorder with. The requirement is changed to say so, rather than left to
contradict the code.

**Not in this change:** no new credential is stored, no credential is
managed here, and the Drive credential stays where it is — in the
environment, not on the screen.

## Capabilities

### Modified Capabilities

- `api-credentials`: the settings screen exposes one machine-to-machine
  secret — the upload endpoint's address — because the owner's own recorder
  is configured with it. The secret is read from the environment and shown
  nowhere else.

## Impact

- **App code:** the settings page renders the address at the top, from a
  small module that composes it from the environment; a small client
  component holds the copy button.
- **Configuration:** one non-secret variable names the public address of the
  upload endpoint. The secret itself is already in the environment.
- **Security:** the address reaches the browser for the owner's session
  only, and is in the page's HTML. It is not in the database, not in a log,
  and not in any other response.
