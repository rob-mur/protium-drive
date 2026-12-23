@capability:storage-space
Feature: The mount shows how much Proton storage is used and free

  `df` on the mounted folder asks rclone for the size and free space of the file system, and rclone
  asks the serve: a PROPFIND of the served root, for the WebDAV quota properties. The serve answers
  them from the account's user record, which it reads at most once every 10 minutes. A failed read
  never fails the PROPFIND.

  @id:the-served-root-answers-the-proton-storage-used-and-available
  Scenario: A PROPFIND of the served root answers the storage the account uses, and the storage left, and a folder in it answers none
    Given the Drive's account uses 1 GiB of its 5 GiB
    And the Drive's My files holds the folder "Photos"
    When a WebDAV client asks about the served root
    Then each answer about the served root says 1 GiB used and 4 GiB available
    When a WebDAV client asks about the folder "Photos"
    Then the answer about "Photos" says nothing of the storage

  @id:df-on-the-mount-shows-the-proton-storage
  Scenario: df on the mounted folder shows the account's storage as the size, and the storage left as available
    Given the Drive's account uses 1 GiB of its 5 GiB
    And the user mounts the Drive at a folder
    When the user asks df about the mounted folder
    Then df shows the mounted folder with a size of 5 GiB, of which 4 GiB is available

  @id:the-serve-reads-the-user-record-once-for-many-propfinds
  Scenario: Many PROPFINDs of the served root within 10 minutes read the account's user record once
    Given the Drive's account uses 1 GiB of its 5 GiB
    When a WebDAV client asks about the served root 20 times
    Then each answer about the served root says 1 GiB used and 4 GiB available
    And the serve asked the Drive for the user record once

  @id:the-serve-reads-the-user-record-again-after-10-minutes
  Scenario: A PROPFIND of the served root more than 10 minutes after the last read reads the account's user record again
    Given the Drive's account uses 1 GiB of its 5 GiB
    When a WebDAV client asks about the served root
    And 11 minutes pass
    And a WebDAV client asks about the served root
    Then each answer about the served root says 1 GiB used and 4 GiB available
    And the serve asked the Drive for the user record twice

  @id:a-failed-read-of-the-user-record-leaves-the-storage-out
  Scenario: When the user record cannot be read, a PROPFIND of the served root still answers, without the storage, and the serve warns once
    Given the Drive's account uses 1 GiB of its 5 GiB
    And the Drive fails the next request for the user record
    When a WebDAV client asks about the served root 5 times
    Then each answer about the served root says nothing of the storage
    And the serve warned once that it could not read the Proton storage
    And the serve asked the Drive for the user record once
