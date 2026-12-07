# Spec Delta

## Purpose

Lets the owner name the people in a recording automatically, so a transcript
arrives with real names instead of anonymous `Speaker A` / `Speaker B` labels,
while leaving the owner free to correct any name by hand.

## ADDED Requirements

### Requirement: The owner declares who appears in their recordings
The system SHALL let the owner store a list of known speakers — real names, or
roles when the names are unknown — and SHALL let the owner turn speaker
identification off. The list SHALL be stored so it can be read back and edited,
and SHALL NOT be stored in the encrypted credential store, because it is a
preference rather than a secret.

#### Scenario: The owner saves a list of names
- **WHEN** the owner enters a list of known speakers and saves it
- **THEN** the list is stored and is used for later transcriptions

#### Scenario: The owner saves a list of roles
- **WHEN** the owner saves roles instead of names
- **THEN** the roles are stored and are used to label the speakers

#### Scenario: The owner clears the list
- **WHEN** the owner clears the known-speaker list
- **THEN** no speaker identification is requested and transcripts keep their
  anonymous labels

#### Scenario: The list is not a credential
- **WHEN** the settings screen reports the state of every credential
- **THEN** no field for the known-speaker list appears among the credentials

### Requirement: A recording's speakers are named automatically
When a known-speaker list is configured, the system SHALL request speaker
identification alongside the transcription, and SHALL present each speaker in
the finished transcript under the name or role assigned to them.

#### Scenario: A transcript is named by the service
- **WHEN** a recording is transcribed while a known-speaker list is configured
- **THEN** each of its speakers is shown under the name or role assigned to
  them rather than an anonymous label

#### Scenario: The owner sees the assigned names
- **WHEN** the owner opens a finished recording that was named automatically
- **THEN** the assigned names are shown for its speakers

#### Scenario: The transcript email shows the assigned names
- **WHEN** the transcript email for an automatically named recording is sent
- **THEN** each passage is labelled with the assigned name or role

### Requirement: A recording with one speaker is not given an invented name
The system SHALL NOT assign a name or role to a recording that contains only
one speaker, because there is nothing to disambiguate, and SHALL leave that
recording's speaker labelled as it was.

#### Scenario: A solo recording keeps its single speaker
- **WHEN** a recording containing only one speaker is transcribed while a
  known-speaker list is configured
- **THEN** its speaker is not assigned one of the configured names

### Requirement: The owner's manual corrections take precedence
The system SHALL seed a recording's speaker-name map with the automatically
assigned names, and SHALL keep any name the owner has set by hand. A manual
correction SHALL survive a later automatic assignment to the same recording.

#### Scenario: An automatic name is the starting value
- **WHEN** the owner opens the rename control for an automatically named
  recording
- **THEN** the assigned names are the starting values shown

#### Scenario: The owner overrides an automatic name
- **WHEN** the owner renames a speaker on an automatically named recording and
  saves
- **THEN** the transcript shows the name the owner chose

#### Scenario: A manual correction is not overwritten
- **WHEN** a recording with a manually renamed speaker is assigned automatic
  names again
- **THEN** the manually chosen name is kept

### Requirement: An existing transcript can be named after the fact
The system SHALL allow a transcript that has already been transcribed to have
its speakers named, without the audio being transcribed again and without the
transcript being replaced.

#### Scenario: A stored transcript is named
- **WHEN** the owner asks for a stored transcript to be named
- **THEN** its speakers are assigned names and the transcript keeps its
  original text

#### Scenario: The audio is not transcribed again
- **WHEN** a stored transcript is named
- **THEN** no new transcription is submitted for it
