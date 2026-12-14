@capability:file-operations
Feature: Deleting, renaming, moving and making folders through the mount

  @id:a-file-deleted-through-the-mount-goes-to-the-drive-trash
  Scenario: A file deleted through the mount goes to the Drive's trash
    Given a Drive whose My files holds the file "Photos/beach.jpg" containing "sand and sea"
    And the user mounts the Drive at a folder
    When the user deletes the mounted file "Photos/beach.jpg"
    Then within 60 seconds the Drive's trash holds only "Photos/beach.jpg", which is no longer in its folder

  # Red on main: rm -r trashes each file, then the folder (#267).
  @id:a-folder-deleted-through-the-mount-goes-to-the-drive-trash-as-one-folder
  Scenario: A folder deleted through the mount, with files in it, goes to the Drive's trash as one folder
    Given a Drive whose My files holds the file "Photos/beach.jpg" containing "sand and sea"
    And the Drive's My files holds the file "Photos/hill.jpg" containing "green hill"
    And the user mounts the Drive at a folder
    When the user deletes the mounted folder "Photos" and everything in it
    Then within 60 seconds the Drive's trash holds only "Photos", which is no longer in its folder

  @id:a-file-renamed-through-the-mount-keeps-its-node
  Scenario: A file renamed through the mount has the new name on the Drive, and keeps its node
    Given a Drive whose My files holds the file "Photos/beach.jpg" containing "sand and sea"
    And the user mounts the Drive at a folder
    When the user renames the mounted file "Photos/beach.jpg" to "Photos/shore.jpg"
    Then within 60 seconds the Drive holds "Photos/shore.jpg" as the node that was "Photos/beach.jpg", containing "sand and sea", and holds no "Photos/beach.jpg"

  @id:a-file-moved-through-the-mount-keeps-its-node
  Scenario: A file moved to another folder through the mount is in the new folder on the Drive, and keeps its node
    Given a Drive whose My files holds the file "Photos/beach.jpg" containing "sand and sea"
    And the Drive's My files holds the folder "Archive"
    And the user mounts the Drive at a folder
    When the user moves the mounted file "Photos/beach.jpg" to "Archive/beach.jpg"
    Then within 60 seconds the Drive holds "Archive/beach.jpg" as the node that was "Photos/beach.jpg", containing "sand and sea", and holds no "Photos/beach.jpg"

  @id:a-file-moved-with-a-new-name-through-the-mount-keeps-its-node
  Scenario: A file moved to another folder with a new name through the mount has both on the Drive, and keeps its node
    Given a Drive whose My files holds the file "Photos/beach.jpg" containing "sand and sea"
    And the Drive's My files holds the folder "Archive"
    And the user mounts the Drive at a folder
    When the user moves the mounted file "Photos/beach.jpg" to "Archive/shore.jpg"
    Then within 60 seconds the Drive holds "Archive/shore.jpg" as the node that was "Photos/beach.jpg", containing "sand and sea", and holds no "Photos/beach.jpg"

  @id:a-folder-made-through-the-mount-is-on-the-drive
  Scenario: A folder made through the mount is on the Drive
    Given a Drive whose My files holds the folder "Photos"
    And the user mounts the Drive at a folder
    When the user makes the mounted folder "Photos/2026"
    Then within 60 seconds the Drive holds the folder "Photos/2026"
