# Spec Delta

## Purpose

Puts the address a recording can be pushed to where the owner can find it:
the settings screen, at the top, in full.

## ADDED Requirements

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

## MODIFIED Requirements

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
