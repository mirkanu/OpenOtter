# phone-upload Specification

## Purpose

Lets the owner push a recording to the app from the phone with one or two
taps — the recorder's own multipart POST — so that a recording made on the
phone is transcribed, stored and emailed without a browser, a file picker or a
settings menu.

## Requirements

### Requirement: A recording pushed from the phone is accepted
The system SHALL accept the recording app's multipart POST, take the audio
part out of it, and place that audio in the watched inbox, so that the
recording is transcribed, stored and emailed by the same pipeline that
handles every other recording.

#### Scenario: A pushed recording reaches the app
- **WHEN** the owner pushes a recording to the upload endpoint from the
  recording app
- **THEN** the audio is placed in the watched inbox and is transcribed, stored
  and emailed without anyone opening the app

#### Scenario: The recording is one request
- **WHEN** the owner pushes a recording
- **THEN** the whole recording is sent in a single request and no second
  transfer is needed to complete it

#### Scenario: The audio part is the one that is kept
- **WHEN** a pushed request carries the recording's name and title beside the
  audio
- **THEN** the audio is what is stored, and the name and title are used as
  metadata rather than as audio

### Requirement: The upload endpoint is authenticated
The system SHALL refuse a request that does not carry the shared secret, and
SHALL write nothing for a refused request, because the endpoint is on the
public internet and every accepted recording costs money.

#### Scenario: A request without the secret is refused
- **WHEN** a request arrives at the upload endpoint without the shared secret
- **THEN** the request is refused and no file is written

#### Scenario: A request with the wrong secret is refused
- **WHEN** a request arrives at the upload endpoint with a secret that is not
  the shared secret
- **THEN** the request is refused and no file is written

#### Scenario: The secret is not in the logs
- **WHEN** a request is accepted or refused
- **THEN** the shared secret does not appear in the receiver's logs, in the
  response, or in the app

### Requirement: A pushed recording keeps the name and the time the owner gave it
The system SHALL take the recording's name and title from the request and use
the title as the recording's name, and SHALL take the time the recording was
made from the file name the recorder sends, because the audio VRP produces
carries no usable date of its own.

#### Scenario: The recording is listed under its own title
- **WHEN** a recording is pushed with the title `Jeff Aloqiot 11 December 2026
  14:00:09`
- **THEN** the recording is listed under that name and not under a hash

#### Scenario: The recording keeps the time it was made
- **WHEN** a recording named `Jeff Aloqiot 11 December 2026 140009.m4a` is
  pushed
- **THEN** the recording's recorded date is 11 December 2026 at 14:00:09 in the
  owner's time zone, not the time it happened to arrive

#### Scenario: A recording with no timestamp in its name falls back to its arrival
- **WHEN** a recording is pushed whose file name carries no date and time
- **THEN** the recording's recorded date is the time the push was received

#### Scenario: An unparsable date does not lose the recording
- **WHEN** a recording is pushed whose file name carries a date that cannot be
  read
- **THEN** the recording is still accepted and is stored with its arrival time

### Requirement: A pushed recording is taken in as it arrives, not held in memory
The system SHALL write the audio of a pushed recording to disk as it arrives,
so that the size of the recording does not decide whether the host can take
it, and SHALL leave no file behind when an upload is interrupted.

#### Scenario: A long recording does not fill the host's memory
- **WHEN** a large recording is pushed
- **THEN** the receiver's memory use does not grow with the size of the
  recording, and the recording is written to disk as it arrives

#### Scenario: An interrupted upload leaves nothing to be mistaken for a recording
- **WHEN** a push is interrupted before the audio is complete
- **THEN** no file that looks like a finished recording is left in the watched
  inbox

### Requirement: Only audio is accepted
The system SHALL accept only the audio formats the app supports, and SHALL
refuse a push whose file is not one of them, so that a stray file cannot be
transcribed.

#### Scenario: A push that is not audio is refused
- **WHEN** a request carries a file that is not a supported audio format
- **THEN** the request is refused and no file is written

### Requirement: A recording pushed twice is transcribed once
The system SHALL identify a recording by the content of its bytes, so that the
same recording pushed twice — twice from the phone, or once from the phone
and once from Drive — produces one stored recording and one transcription.

#### Scenario: The same recording is pushed twice
- **WHEN** the owner pushes the same recording twice
- **THEN** it is transcribed once and appears as one recording

#### Scenario: The same recording is pushed under two names
- **WHEN** the same recording is pushed once with a title and once with a
  different title
- **THEN** it is transcribed once and appears as one recording

### Requirement: The upload endpoint carries a recording in one request
The system SHALL address the upload endpoint at the production host directly,
over TLS, rather than through the edge proxy, so that a recording larger than
the proxy's per-request limit can be pushed in one request.

#### Scenario: A recording larger than the proxy's limit is pushed
- **WHEN** the owner pushes a recording larger than the edge proxy's
  per-request limit
- **THEN** the request is accepted in one piece and the recording is
  transcribed

#### Scenario: The endpoint is reached over TLS
- **WHEN** the owner pushes a recording
- **THEN** the request is made over a connection with a valid certificate, and
  the shared secret is not sent in the clear
