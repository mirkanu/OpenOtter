# transcript-speakers Specification

## Purpose

Lets the owner name the people in a recording automatically, so a transcript
arrives with real names instead of anonymous `Speaker A` / `Speaker B` labels,
while leaving the owner free to correct any name by hand.

## Requirements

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
identification for the completed transcript, and SHALL present each speaker in
the finished transcript under the name or role assigned to them. The assignment
SHALL be keyed by the transcript's own diarisation labels, and SHALL be stored
apart from the owner's manual names.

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

#### Scenario: The transcript itself is not rewritten
- **WHEN** a transcript is identified
- **THEN** the stored transcript keeps its original text and its original
  speaker labels

### Requirement: A recording with one speaker is not given an invented name
The system SHALL NOT assign a name or role to a recording that contains only
one speaker, because there is nothing to disambiguate, and SHALL leave that
recording's speaker labelled as it was. The system SHALL determine the number
of speakers before requesting identification, so that no identification is
requested for such a recording.

#### Scenario: A solo recording keeps its single speaker
- **WHEN** a recording containing only one speaker is transcribed while a
  known-speaker list is configured
- **THEN** its speaker is not assigned one of the configured names

#### Scenario: No identification is requested for a solo recording
- **WHEN** a recording containing only one speaker is transcribed while a
  known-speaker list is configured
- **THEN** no speaker identification is requested for it

### Requirement: The owner's manual corrections take precedence
The system SHALL keep the automatically assigned names in a store separate from
the names the owner has set by hand, and SHALL resolve a speaker's displayed
name as the owner's name if there is one, otherwise the automatic name,
otherwise the anonymous label. A manual correction SHALL survive a later
automatic assignment to the same recording.

#### Scenario: The owner overrides an automatic name
- **WHEN** the owner renames a speaker on an automatically named recording and
  saves
- **THEN** the transcript shows the name the owner chose

#### Scenario: A manual correction is not overwritten
- **WHEN** a recording with a manually renamed speaker is assigned automatic
  names again
- **THEN** the manually chosen name is kept

#### Scenario: The automatic name is shown when there is no manual name
- **WHEN** a recording has an automatically assigned name and no name the owner
  has set by hand for that speaker
- **THEN** the automatic name is shown

#### Scenario: The owner can take a name back
- **WHEN** the owner replaces an automatically assigned name with the speaker's
  own label
- **THEN** the speaker is shown under that label, and a later automatic
  assignment does not put the automatic name back

### Requirement: An existing transcript can be named after the fact
The system SHALL allow a transcript that has already been transcribed to have
its speakers named, without the audio being transcribed again and without the
transcript being replaced. A recording whose audio has expired SHALL still be
nameable.

#### Scenario: A stored transcript is named
- **WHEN** the owner asks for a stored transcript to be named
- **THEN** its speakers are assigned names and the transcript keeps its
  original text

#### Scenario: The audio is not transcribed again
- **WHEN** a stored transcript is named
- **THEN** no new transcription is submitted for it

#### Scenario: A recording whose audio has expired is named
- **WHEN** a recording whose audio file no longer exists is asked to be named
- **THEN** its speakers are assigned names from its stored transcript, without
  the audio file being read
