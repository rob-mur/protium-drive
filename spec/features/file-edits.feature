@capability:file-edits
Feature: Changing a file through the mount

  A change to a file that is already on the Drive uploads a new revision of the same node. The node
  keeps its identity, its history and its share links, and the old content stays in its revisions.

  @id:a-file-changed-through-the-mount-is-a-new-revision-of-its-node
  Scenario: A file changed through the mount has the new content on the Drive, keeps its node, and has one more revision
    Given a Drive whose My files holds the file "Photos/beach.jpg" containing "sand and sea"
    And the user mounts the Drive at a folder
    When the user writes "sand and snow" to the mounted file "Photos/beach.jpg"
    Then within 60 seconds the Drive holds "Photos/beach.jpg" as the node it was, with 2 revisions, the active one containing "sand and snow"

  @id:a-file-changed-through-the-mount-keeps-its-old-content-in-the-earlier-revision
  Scenario: The earlier revision of a file changed through the mount still holds the old content
    Given a Drive whose My files holds the file "Photos/beach.jpg" containing "sand and sea"
    And the user mounts the Drive at a folder
    When the user writes "sand and snow" to the mounted file "Photos/beach.jpg"
    Then within 60 seconds the Drive's revisions of "Photos/beach.jpg" hold "sand and sea", then "sand and snow"

  @id:a-file-changed-twice-through-the-mount-has-two-new-revisions
  Scenario: A file changed twice through the mount has two new revisions, and the Drive shows the last change
    Given a Drive whose My files holds the file "Photos/beach.jpg" containing "sand and sea"
    And the user mounts the Drive at a folder
    When the user writes "sand and snow" to the mounted file "Photos/beach.jpg"
    And the user waits up to 60 seconds for the Drive to hold "Photos/beach.jpg" containing "sand and snow"
    And the user writes "sand and stone" to the mounted file "Photos/beach.jpg"
    Then within 60 seconds the Drive holds "Photos/beach.jpg" as the node it was, with 3 revisions, the active one containing "sand and stone"

  @id:a-file-emptied-through-the-mount-has-an-empty-active-revision
  Scenario: A file emptied through the mount has an empty active revision on the Drive, and keeps its node
    Given a Drive whose My files holds the file "Photos/beach.jpg" containing "sand and sea"
    And the user mounts the Drive at a folder
    When the user truncates the mounted file "Photos/beach.jpg" to 0 bytes
    Then within 60 seconds the Drive holds "Photos/beach.jpg" as the node it was, with 2 revisions, the active one containing ""

  @id:a-file-changed-through-the-mount-reads-back-new-after-the-upload
  Scenario: The mount shows the new content of a changed file when it reads the file again after the upload
    Given a Drive whose My files holds the file "Photos/beach.jpg" containing "sand and sea"
    And the user mounts the Drive at a folder
    When the user writes "sand and snow" to the mounted file "Photos/beach.jpg"
    And the user waits up to 60 seconds for the Drive to hold "Photos/beach.jpg" containing "sand and snow"
    And the mount is stopped
    And the mount's file cache is emptied
    And the user starts the mount again on the same port
    And the user reads the mounted file "Photos/beach.jpg"
    Then the mounted file holds "sand and snow", and the mounted folder "Photos" holds exactly "beach.jpg"
