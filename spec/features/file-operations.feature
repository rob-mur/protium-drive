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

  # Red on main: rclone retries the 502, and the retry trashes the file (#267).
  @id:a-file-the-drive-refuses-to-trash-shows-again-in-the-mount
  Scenario: A file deleted through the mount that the Drive refuses to trash shows again, and stays on the Drive
    Given a Drive whose My files holds the file "Photos/beach.jpg" containing "sand and sea"
    And the Drive refuses "Photos/beach.jpg" in its answer to the next trash of it
    And the user mounts the Drive at a folder with a dir cache time of "5s"
    When the user deletes the mounted file "Photos/beach.jpg"
    And the trash of "Photos/beach.jpg" reaches the Drive
    Then within 15 seconds the mounted folder "Photos" holds exactly "beach.jpg"
    And the Drive holds "Photos/beach.jpg" as the node it was, outside its trash, and its trash holds nothing
    And the serve logged one warning that names "Photos/beach.jpg"

  # Red on main: rclone retries the 502, and the retry trashes the file (#267).
  @id:a-file-whose-trash-meets-a-drive-server-error-shows-again-in-the-mount
  Scenario: A file deleted through the mount whose trash meets a Drive server error shows again, and stays on the Drive
    Given a Drive whose My files holds the file "Photos/beach.jpg" containing "sand and sea"
    And the Drive answers the next trash of "Photos/beach.jpg" with a server error
    And the user mounts the Drive at a folder with a dir cache time of "5s"
    When the user deletes the mounted file "Photos/beach.jpg"
    And the trash of "Photos/beach.jpg" reaches the Drive
    Then within 15 seconds the mounted folder "Photos" holds exactly "beach.jpg"
    And the Drive holds "Photos/beach.jpg" as the node it was, outside its trash, and its trash holds nothing
    And the serve logged one warning that names "Photos/beach.jpg"

  # Red on main: the serve logs a second rate-limit warning for the trash the pause refuses (#313).
  @id:a-file-whose-trash-the-rate-limit-pause-refuses-shows-again-in-the-mount
  Scenario: A file deleted through the mount whose trash the rate-limit pause refuses shows again, with no second rate-limit warning
    Given a Drive whose My files holds the file "Photos/beach.jpg" containing "sand and sea"
    And the Drive's My files holds the folder "Videos"
    And the Drive rate-limits the next listing of "Videos"
    And the user mounts the Drive at a folder with a dir cache time of "5s"
    When the user deletes the mounted file "Photos/beach.jpg", and lists the mounted folder "Videos" before its trash goes to the Drive
    And the trash of "Photos/beach.jpg" is sent while the rate-limit pause lasts, and then the 30 seconds of the pause pass
    Then the delete of "Photos/beach.jpg" succeeded, and its trash was sent during the rate-limit pause
    And within 15 seconds the mounted folder "Photos" holds exactly "beach.jpg"
    And the Drive holds "Photos/beach.jpg" as the node it was, outside its trash, and its trash holds nothing
    And the serve logged one rate-limit warning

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

  # rclone deletes the target before it moves, so only another WebDAV client reaches this (#281).
  @id:a-file-moved-onto-an-existing-file-through-the-serve-replaces-it-and-trashes-the-old-one
  Scenario: A file a WebDAV client moves onto an existing file through the serve replaces it, and the replaced file goes to the Drive's trash
    Given a Drive whose My files holds the file "Photos/beach.jpg" containing "sand and sea"
    And the Drive's My files holds the file "Photos/shore.jpg" containing "pebbles"
    When the user's WebDAV client moves "Photos/beach.jpg" onto the existing "Photos/shore.jpg" with Overwrite set to T
    Then the serve answered the move with 204, and within 10 seconds the Drive holds "Photos/shore.jpg" as the node that was "Photos/beach.jpg", containing "sand and sea", its trash holds only the "Photos/shore.jpg" it replaced, and it holds no "Photos/beach.jpg"

  @id:a-folder-made-through-the-mount-is-on-the-drive
  Scenario: A folder made through the mount is on the Drive
    Given a Drive whose My files holds the folder "Photos"
    And the user mounts the Drive at a folder
    When the user makes the mounted folder "Photos/2026"
    Then within 60 seconds the Drive holds the folder "Photos/2026"
