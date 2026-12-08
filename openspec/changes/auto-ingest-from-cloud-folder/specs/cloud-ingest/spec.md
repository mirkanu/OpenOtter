# Spec Delta

## Purpose

Lets recordings reach the app without a browser — synced from a nominated
Google Drive folder — and be transcribed, stored and emailed without anyone
watching a progress bar.

## ADDED Requirements

### Requirement: The app watches a folder for new recordings
The system SHALL maintain a watched directory that new recordings are placed
into, and SHALL look there for audio files that have not been processed yet.

#### Scenario: A new file is found
- **WHEN** a supported audio file appears in the watched directory and has not
  been processed before
- **THEN** the system submits it for transcription and records it as pending

#### Scenario: A file that is not audio is ignored
- **WHEN** a file that is not a supported audio format appears in the watched
  directory
- **THEN** the system does not submit it for transcription

#### Scenario: A file that has already been processed is ignored
- **WHEN** a file that has already been processed appears in the watched
  directory again
- **THEN** the system does not submit it for transcription again

### Requirement: A nominated Google Drive folder can be ingested
The system SHALL support ingesting a nominated folder of the owner's Google
Drive into the watched directory, so that recordings exported by the recording
app to Google Drive reach the app without anyone opening the app.

#### Scenario: A Drive recording is picked up
- **WHEN** a recording is exported to the nominated Google Drive folder and the
  ingest runs
- **THEN** it is transcribed and stored like an uploaded one

#### Scenario: A Drive file that is not audio is ignored
- **WHEN** the Google Drive folder contains a file that is not a supported
  audio format
- **THEN** it is not transcribed

#### Scenario: The metadata file beside a recording is ignored
- **WHEN** the recording app writes a metadata file next to a recording in the
  Google Drive folder
- **THEN** that metadata file is not transcribed

#### Scenario: A long recording reaches the app
- **WHEN** a recording too large to upload through the app's own public
  address is in the Google Drive folder and the ingest runs
- **THEN** it is transcribed and stored like any other recording

### Requirement: The Drive source reads one folder and changes nothing
The system SHALL access Google Drive with a read-only credential scoped to the
nominated folder, and SHALL neither read files outside that folder nor
create, modify or delete anything in the owner's Drive.

#### Scenario: Nothing outside the folder is read
- **WHEN** the ingest runs
- **THEN** no file outside the nominated folder is fetched or transcribed

#### Scenario: The Drive is never written to
- **WHEN** the ingest runs
- **THEN** no file in the owner's Google Drive is created, changed or deleted

### Requirement: The Drive credential never reaches the app's settings or the browser
The system SHALL hold the Google Drive credential only in the server's
environment, and SHALL never expose it through the settings screen, an API
response or the browser.

#### Scenario: The settings screen does not offer the Drive credential
- **WHEN** the owner opens the settings screen
- **THEN** the Drive credential is not listed among the offered credentials and
  no stored value is shown

#### Scenario: The credential is not in the browser
- **WHEN** any page of the app is served
- **THEN** the Drive credential does not appear in the response

### Requirement: The same recording is transcribed only once
The system SHALL identify a recording by the content of its bytes, so that the
same recording arriving twice — exported twice, renamed in Drive, or present
in the folder under a second name — produces one stored recording and one
transcription.

#### Scenario: The same recording arrives twice
- **WHEN** the same recording is exported to the Google Drive folder twice
- **THEN** it is transcribed once and appears as one recording

#### Scenario: The same recording arrives under two names
- **WHEN** the same recording is present in the Google Drive folder under two
  different file names
- **THEN** it is transcribed once and appears as one recording

### Requirement: An ingested recording completes without a browser
The system SHALL complete an ingested recording on its own — storing the
transcript and sending the transcript email — without anyone opening the app
and without a page polling for the result.

#### Scenario: The transcript is stored
- **WHEN** an ingested recording finishes transcribing
- **THEN** its transcript is stored against the recording and is visible in
  the recordings list

#### Scenario: The transcript email is sent
- **WHEN** an ingested recording finishes transcribing
- **THEN** the transcript email for that recording is sent to the configured
  address

#### Scenario: Completion is timely
- **WHEN** an ingested recording finishes transcribing
- **THEN** its transcript is stored and its email sent within minutes rather
  than at the next daily cleanup

#### Scenario: A failed transcription sends no email
- **WHEN** an ingested recording's transcription fails
- **THEN** no transcript email is sent for it and the failure is visible on the
  recording

### Requirement: Ingested recordings are kept on the same terms as uploaded ones
An ingested recording SHALL be subject to the same retention and transcript
preservation rules as an uploaded one: its audio expires on the configured
schedule while its transcript is kept.

#### Scenario: An ingested recording's audio expires
- **WHEN** an ingested recording passes its retention horizon
- **THEN** its audio file is removed and its transcript is kept

#### Scenario: An ingested recording is pinned
- **WHEN** an ingested recording is pinned within its retention window
- **THEN** its audio is kept, as it is for an uploaded recording
