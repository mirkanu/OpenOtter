# Spec Delta

## Purpose

Lets the owner manage the app's third-party API credentials from the settings
screen — storing them encrypted, reporting only whether a credential is present,
and having the running app use the stored value without a restart.

## MODIFIED Requirements

### Requirement: Eligible credentials are browser-obtainable
The system SHALL expose in the settings screen only credentials the owner can
obtain using a browser, and SHALL NOT expose machine-to-machine secrets (such
as the cleanup cron's bearer secret) or credentials for features that no code
reads yet. Each eligible credential SHALL be presented in the settings section
that owns it.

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
