# Design

## Context

The owner configures Voice Recorder Pro by hand, on their phone, with an
address that carries a shared secret. They were given that address once.

The settings screen is behind Cloudflare Access with the owner's own
identity, and it already carries the things their own tools need: the
AssemblyAI key, the Resend key, the address their transcripts are sent to.
The upload address is the same kind of thing — a value the owner carries to
another machine — and it belongs on that screen.

The `api-credentials` capability says the screen shows only credentials the
owner can obtain in a browser, and no machine-to-machine secrets. The upload
secret is a machine-to-machine secret, so the requirement is changed rather
than left to contradict the code.

## Goals / Non-Goals

**Goals:**

- The address is visible at the top of the settings screen, in full, and
  copyable in one tap.
- The secret comes from the environment and is not stored anywhere.
- The screen says what the address is for, so the owner does not have to
  remember what it was for.

**Non-Goals:**

- No credential is managed here. The upload secret cannot be saved, replaced
  or cleared from the screen; it is rotated in the environment, like the
  cron secret.
- The Drive credential stays in the environment and is not shown.
- No new API route: the settings page is already rendered on the server for
  each request, so it reads the environment directly. Nothing else in the
  app carries the secret.

## Decisions

### The page reads the environment, rather than an API route fetching it

The settings page is a server component rendered per request
(`force-dynamic`). It can read the environment itself, so there is no new
route, no fetch, and no second place the secret could leak from.

**Why not a route:** a route would put the secret in an API response, and
the requirement says no response other than the settings screen carries it.
A route would also be a second thing to get wrong.

### The address is composed from two environment variables

`UPLOAD_ENDPOINT_URL` names the public address of the endpoint
(`https://upload.gsdlabs.dev`) and `VRP_UPLOAD_TOKEN` is the secret. The
address the owner copies is the two joined.

**Why two:** the public address is not a secret and belongs in the process
definition, where the other non-secret values live. The secret is already in
the shared environment file, beside `CRON_SECRET`.

**If either is missing**, the screen says the endpoint is not configured and
shows nothing. That is the state a fresh install is in, and it is better
than showing half an address.

### It is shown in full, and it is not masked

The owner has to paste it into another machine. A masked value would have
to be revealed, and the value would reach the browser either way.

**The trust boundary is the owner's own sign-in.** The settings screen is
behind Cloudflare Access with the owner's identity, and the app itself is
behind the same gate. Anyone who can read this address could already open
the app. What the address adds is the ability to push audio — which costs
the owner AssemblyAI time, and which the endpoint's size cap and hourly
budget bound.

### It is at the top of the screen, above the form

The owner asked for it prominently, and it is the thing they come to the
settings screen for when they are setting up their recorder. It is a card
of its own, between the heading and the settings form.

### The copy button is a client component

Everything else on the settings screen is already a client component, so
the card is a small one of its own: the address in a selectable block, and
a button that copies it and says it has.

## Risks / Trade-offs

- **The address is in the page's HTML.** It is in the environment, not the
  database, and it is in no log and no other response. A page that is
  shared — a screenshot, a paste into a chat — shares the secret with it.
  The same is true of the terminal the address was first given in.
- **Rotating the secret means restarting the app** for the screen to show
  the new address. The restart script does that, and the owner's recorder
  has to be pointed at the new address.
- **A secret in a page is a secret a browser may keep.** The page is not
  cached (`force-dynamic`) and the app is behind a gate, but the address
  stays in the tab until it is closed.

## Migration Plan

1. Merge the change and deploy it.
2. Nothing else: the two environment variables are already there.
3. Check that the settings screen shows the address.

**Rollback:** remove the card. The endpoint keeps working; only the screen
loses the address.
