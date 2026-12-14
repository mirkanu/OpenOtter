# Tasks

## 1. The address on the screen

- [x] 1.1 Write the module that composes the upload address from the
  environment (`src/lib/upload-endpoint.ts`): the public address and the
  secret, joined; nothing when either is missing. Verify that it returns
  the whole address and that it returns nothing when the secret is absent.
- [x] 1.2 Put the card at the top of the settings screen, above the form:
  the address in a selectable block, a button that copies it, and a line
  saying that pointing the recorder at it makes a shared recording appear.
  Verify that the settings page's HTML carries the address and that the card
  is above the settings form.
- [x] 1.3 Name the public address of the endpoint in the process definition
  (`UPLOAD_ENDPOINT_URL`), beside the other non-secret values. Verify that
  the process definition holds no secret of its own.

## 2. What it must not do

- [x] 2.1 Prove the secret is not stored: the database holds no copy of it,
  and no response other than the settings screen carries it. Verify by
  searching the database file for the secret and by checking that the
  settings API responses do not contain it.
- [x] 2.2 Prove the Drive credential and the cron secret are still absent
  from the screen. Verify that the settings page's HTML carries neither.

## 3. Verification

- [x] 3.1 Extend the verifier for this change with the checks above, and
  run it, the type-check and the existing verifiers. Verify that the
  verifier fails when the card is removed.
- [x] 3.2 Deploy and check the live settings screen: the address is at the
  top, it copies, and the endpoint still works.
