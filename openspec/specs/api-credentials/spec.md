# api-credentials Specification

## Purpose

Lets the owner manage the app's third-party API credentials from the settings
screen — storing them encrypted, reporting only whether a credential is present,
and having the running app use the stored value without a restart.

## Requirements

### Requirement: Eligible credentials are browser-obtainable
The system SHALL expose in the settings screen only credentials the owner can
obtain using a browser, and SHALL NOT expose machine-to-machine secrets (such
as the cleanup cron's bearer secret) or credentials for features that no code
reads yet. Each eligible credential SHALL be presented in the settings section
that owns it.

The upload endpoint's shared secret is the one exception: it is shown in
full, as the upload address, because the owner's recorder is configured
with it.

#### Scenario: Settings screen lists the AssemblyAI key
- **WHEN** the owner opens the settings screen
- **THEN** the screen lists the AssemblyAI API key as a settable credential in the API keys section

#### Scenario: Settings screen lists the Resend key
- **WHEN** the owner opens the settings screen
- **THEN** the screen lists the Resend API key as a settable credential in the email section

#### Scenario: Settings screen omits the cron secret
- **WHEN** the owner opens the settings screen
- **THEN** no field for the cleanup cron's bearer secret is present

#### Scenario: Settings screen omits unused providers
- **WHEN** the owner opens the settings screen
- **THEN** no field for a provider whose credentials no code reads is present

#### Scenario: Settings screen shows the upload address
- **WHEN** the owner opens the settings screen
- **THEN** the upload endpoint's address is shown at the top of the screen,
  in full, as an address to copy and not as a credential field

#### Scenario: Settings screen omits the Drive credential
- **WHEN** the owner opens the settings screen
- **THEN** the Drive credential is not shown

### Requirement: The upload endpoint's address is shown to the owner
The system SHALL show, at the top of the settings screen, the address a
recording can be pushed to from the owner's phone — the whole address,
including the shared secret it carries — so that the owner can configure
their own recorder with it without having to look it up elsewhere.

The system SHALL read that secret from the environment, SHALL NOT store it
in the database, and SHALL NOT return it in any response other than the
settings screen itself.

#### Scenario: The settings screen shows the upload address
- **WHEN** the owner opens the settings screen
- **THEN** the address a recording can be pushed to is shown at the top of
  the screen, in full

#### Scenario: The address can be copied
- **WHEN** the owner copies the address from the settings screen
- **THEN** the whole address is copied, secret included

#### Scenario: The screen says what the address is for
- **WHEN** the owner opens the settings screen
- **THEN** the screen says that pointing the recorder at the address makes a
  shared recording appear in the list

#### Scenario: An endpoint that is not configured
- **WHEN** the upload endpoint is not configured in the environment
- **THEN** the settings screen says that the endpoint is not configured and
  shows no address

#### Scenario: The secret is not stored
- **WHEN** the owner opens the settings screen
- **THEN** the database holds no copy of the shared secret, and no response
  other than the settings screen carries it

### Requirement: Stored credentials are encrypted at rest
The system SHALL store every credential value encrypted in the database using
authenticated encryption, with the encryption key supplied by the environment
and never written to the database, the settings screen, or any response.

#### Scenario: A saved credential is not readable in the database file
- **WHEN** the owner saves a credential
- **THEN** the value persisted in the database contains no plaintext of that credential

#### Scenario: The encryption key is absent
- **WHEN** the app starts without the encryption key present in its environment
- **THEN** the settings screen reports that secret storage is not initialised and no credential can be saved

#### Scenario: A stored value is decrypted for use
- **WHEN** the app needs the AssemblyAI credential at runtime
- **THEN** it decrypts the stored value using the environment-provided encryption key

### Requirement: Credential values never leave the server
The system SHALL report only whether a credential is present and a masked hint
derived from it, and SHALL NOT return a stored credential value to the browser
in any response.

#### Scenario: Reading credential state
- **WHEN** the owner opens the settings screen
- **THEN** each credential is shown as either not set, or set with a masked hint and no recoverable portion of the value

#### Scenario: Saving a credential returns no value
- **WHEN** the owner saves a credential
- **THEN** the response confirms the credential is set without echoing the value

### Requirement: Credentials can be set, replaced and cleared
The system SHALL let the owner save a credential value, replace an existing one,
and clear it, applying each change immediately without a process restart.

#### Scenario: Saving a new credential
- **WHEN** the owner enters a credential value and saves it
- **THEN** the credential is marked as set and the masked hint updates

#### Scenario: Replacing an existing credential
- **WHEN** the owner enters a different value for a credential already set and saves it
- **THEN** the stored credential is replaced and the masked hint reflects the new value

#### Scenario: Clearing a credential
- **WHEN** the owner clears a credential and confirms
- **THEN** the credential is marked as not set and the stored value is removed

#### Scenario: An empty value is rejected
- **WHEN** the owner submits an empty credential value
- **THEN** the system rejects the submission and leaves the stored credential unchanged

### Requirement: The stored credential is the source of truth
The system SHALL take every eligible credential from the credential store and
SHALL NOT fall back to a credential value held in the environment, and SHALL
apply a newly stored credential to subsequent work without a restart.

#### Scenario: Transcription uses the stored credential
- **WHEN** the app submits audio for transcription
- **THEN** it authenticates with the credential held in the credential store

#### Scenario: The environment holds no credential for transcription
- **WHEN** the environment contains no AssemblyAI credential
- **THEN** transcription still uses the stored credential and succeeds

#### Scenario: A replaced credential applies immediately
- **WHEN** the owner replaces the AssemblyAI API key
- **THEN** the next transcription request uses the new credential without the app being restarted

#### Scenario: Transcription with no credential stored
- **WHEN** a transcription is attempted and no credential is stored
- **THEN** the app fails the attempt with a clear message that the AssemblyAI credential has not been set

#### Scenario: Sending uses the stored Resend credential
- **WHEN** the app sends a transcript email
- **THEN** it authenticates with the Resend credential held in the credential store

#### Scenario: The environment holds no Resend credential
- **WHEN** the environment contains no Resend credential but the credential store holds one
- **THEN** the email is still sent, authenticated with the stored credential
