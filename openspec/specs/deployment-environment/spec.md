# deployment-environment Specification

## Purpose

Stops the app from being restarted into a stale environment, and makes the
restart say so when it happens.

## Requirements

### Requirement: A restart reads the environment file
The system SHALL restart the app from its process definition, so that the
environment file is read again at start time, and SHALL NOT use a restart
that reuses the environment the process manager already holds.

#### Scenario: The environment file changes and the app is restarted
- **WHEN** a variable in the environment file is changed and the app is restarted
- **THEN** the running process holds the new value

#### Scenario: The app is restarted with the environment manager
- **WHEN** the app is restarted through the process manager's reload or restart action
- **THEN** the running process may still hold the previous environment, which the restart script is used to avoid

### Requirement: The environment is persisted for the next restart
The system SHALL persist the running environment into the process manager's saved state, so that a restart which restores from that state brings the app back with the same environment rather than a stale one.

#### Scenario: The process manager restarts and restores from its saved state
- **WHEN** the process manager is restarted and restores the apps from its saved state
- **THEN** the restored app holds the same environment as the one that was saved

#### Scenario: The saved state holds secrets
- **WHEN** the saved state is written
- **THEN** the file holding it is readable only by its owner

### Requirement: A stale environment is detected
The system SHALL compare the values the running process holds against the values in the environment file, and SHALL report a difference as a failure, because a variable that is present but holds an old value breaks the app in the same way as a missing one.

#### Scenario: A variable is present but holds an old value
- **WHEN** the running process holds a value for a variable that differs from the value in the environment file
- **THEN** the restart is reported as failed and the variable is named

#### Scenario: A variable is missing from the running process
- **WHEN** the running process does not hold a required variable
- **THEN** the restart is reported as failed and the variable is named

#### Scenario: A variable is present but empty
- **WHEN** the running process holds an empty value for a required variable
- **THEN** the restart is reported as failed and the variable is named

#### Scenario: The values match
- **WHEN** the running process holds the same values as the environment file
- **THEN** the environment check passes

### Requirement: The app's ability to work is verified, not assumed
The system SHALL verify that the app can reach its credential store before reporting a successful restart, and SHALL distinguish the ways it can fail, so that a broken app is never reported as a working one.

#### Scenario: The master key is absent
- **WHEN** the app cannot read its credential store because the master key is absent
- **THEN** the restart is reported as failed and the missing key is named

#### Scenario: The master key does not match the database
- **WHEN** the app cannot decrypt the stored credentials because the master key does not match
- **THEN** the restart is reported as failed and the mismatch is named

#### Scenario: No credential is stored
- **WHEN** the app has no AssemblyAI credential stored
- **THEN** the restart is reported as failed and the missing credential is named

#### Scenario: The transcription route is not there
- **WHEN** the app does not answer the transcription route
- **THEN** the restart is reported as failed, because the route's absence is not a working app

#### Scenario: The app does not answer at all
- **WHEN** the app does not answer on its port
- **THEN** the restart is reported as failed

#### Scenario: The app is working
- **WHEN** the app reaches its credential store and fails only on the missing probe file
- **THEN** the restart is reported as successful, and no transcription job is created

### Requirement: A secret value is never printed
The system SHALL NOT print the value of any credential, secret or key it reads, and SHALL make its comparisons between digests rather than between the values themselves.

#### Scenario: The restart fails
- **WHEN** the restart is reported as failed
- **THEN** the report names the variable or the condition, and no secret value appears in it

#### Scenario: The environment file holds a secret
- **WHEN** the environment file is read
- **THEN** the value is compared by digest and never written to the output

### Requirement: The restart does not leak the operator's environment
The system SHALL run the process manager under a scrubbed environment, so that variables the operator happens to have exported do not reach the app or the saved state.

#### Scenario: The operator's shell holds a secret
- **WHEN** the restart runs from a shell that has a credential exported
- **THEN** the credential does not appear in the running app's environment or in the saved state

### Requirement: The restart is safe to repeat
The system SHALL refuse to run two restarts at the same time, and SHALL refuse to start a second instance of the app when the app is already running outside the process manager it is talking to.

#### Scenario: Two restarts overlap
- **WHEN** a restart is already running
- **THEN** the second one stops and says why

#### Scenario: Something else already holds the app's port
- **WHEN** the app is not managed by this process manager and the port is already in use
- **THEN** the restart stops rather than starting a second server
