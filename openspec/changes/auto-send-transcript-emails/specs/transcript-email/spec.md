# transcript-email Specification

## Purpose

Delivers a finished transcript to the owner by email — automatically, once per
transcript, to a configurable address, without the owner having to open the app
to collect it.

## ADDED Requirements

### Requirement: The target address is configurable
The system SHALL let the owner set the email address that finished transcripts
are sent to, SHALL validate that value as an email address, and SHALL use the
stored value in preference to any address held in the environment.

#### Scenario: The owner saves a target address
- **WHEN** the owner enters an email address in the settings screen and saves it
- **THEN** the address is stored and later transcripts are sent to it

#### Scenario: An invalid address is rejected
- **WHEN** the owner submits a value that is not a valid email address
- **THEN** the system rejects the submission and the stored address is unchanged

#### Scenario: An empty address is rejected
- **WHEN** the owner submits an empty address
- **THEN** the system rejects the submission and the stored address is unchanged

#### Scenario: A stored address wins over the environment
- **WHEN** the owner has saved a target address and the environment also holds one
- **THEN** the transcript email goes to the stored address

#### Scenario: No stored address
- **WHEN** no target address has been stored and the environment holds one
- **THEN** the transcript email goes to the environment's address

#### Scenario: No address at all
- **WHEN** neither a stored nor an environment address exists
- **THEN** no email is sent and the transcript is unaffected

### Requirement: A completed transcript is emailed automatically
The system SHALL send one email to the target address when a transcription
completes successfully, without the owner asking for it.

#### Scenario: A successful transcription sends an email
- **WHEN** a transcription completes successfully
- **THEN** an email with that transcript is sent to the target address

#### Scenario: A failed transcription sends no email
- **WHEN** a transcription ends in an error
- **THEN** no email is sent for it

#### Scenario: Sending needs no credential from the environment
- **WHEN** a transcript email is sent and the environment holds no Resend credential
- **THEN** the email is sent using the credential held in the credential store

### Requirement: The email carries the transcript and a way back to the app
The system SHALL put the full transcript text in the email body, SHALL label
each passage with its speaker, and SHALL include a link back to the recording
in the app.

#### Scenario: The body contains the full transcript
- **WHEN** the owner receives the email
- **THEN** the body contains every passage of the transcript, not an excerpt

#### Scenario: Passages are labelled with their speaker
- **WHEN** the transcript has more than one speaker
- **THEN** each passage in the body is labelled with the speaker it belongs to

#### Scenario: The email links back to the recording
- **WHEN** the owner receives the email
- **THEN** the body contains a link to that recording in the app

#### Scenario: A recording with no passages
- **WHEN** the transcript contains no speaker passages
- **THEN** the email is still sent, with the plain transcript text and the link

### Requirement: A transcript is emailed exactly once
The system SHALL mark a recording as emailed once its email has been sent, and
SHALL NOT send a second email for the same recording, including when the
transcription is observed by more than one path.

#### Scenario: The same completion is observed twice
- **WHEN** the completion of one transcription is observed by both the client poll and the nightly reconcile
- **THEN** only one email is sent for that transcript

#### Scenario: The owner opens the transcript again
- **WHEN** the owner opens a recording whose email has already been sent
- **THEN** no further email is sent for it

#### Scenario: A send that did not happen is not marked as sent
- **WHEN** sending a transcript email did not succeed
- **THEN** the recording is not marked as emailed

#### Scenario: A retry after an uncertain outcome does not send a second copy
- **WHEN** a send did not report a clear result and is attempted again
- **THEN** the provider returns the original outcome rather than delivering a second copy of the same transcript

### Requirement: A failed send does not fail the transcript
The system SHALL keep the transcript and the recording intact when sending
fails, SHALL record the reason, and SHALL retry a send that failed for a
transcript it took responsibility for.

#### Scenario: The provider rejects the send
- **WHEN** the email provider rejects the send
- **THEN** the transcript is still stored and readable in the app and the failure reason is recorded

#### Scenario: A failed send is retried
- **WHEN** the system took responsibility for delivering a transcript within the last day and the email did not go out
- **THEN** the nightly pass attempts to send its email again

#### Scenario: A transcript older than the retry window is not retried
- **WHEN** the system took responsibility for delivering a transcript more than a day ago and the email did not go out
- **THEN** the nightly pass does not attempt to send its email

#### Scenario: A transcript the system never took responsibility for is not emailed
- **WHEN** a transcript was completed before the system observed it, and no email was ever owed for it
- **THEN** no email is sent for it, at any later time
