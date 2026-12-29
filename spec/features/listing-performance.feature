@capability:listing-performance
Feature: Listing a large folder loads each node once

  @id:listing-a-large-folder-loads-each-photo-once
  Scenario: Listing a folder of 5000 photos loads each photo's node once
    Given a Drive whose My files holds 5000 photos "Photos/2024/IMG_0001.jpg" to "Photos/2024/IMG_5000.jpg"
    When the user lists "Photos/2024"
    Then the listing shows 5000 files from "IMG_0001.jpg" to "IMG_5000.jpg", and the Drive loaded each of their nodes once

  @id:listing-a-large-folder-again-loads-no-node
  Scenario: Listing the same large folder again loads no node
    Given a Drive whose My files holds 5000 photos "Photos/2024/IMG_0001.jpg" to "Photos/2024/IMG_5000.jpg"
    When the user lists "Photos/2024"
    And the user lists "Photos/2024" again
    Then the last listing shows 5000 files, and the Drive listed "Photos/2024" once and loaded 5000 nodes in all

  @id:reading-a-photo-in-a-listed-folder-lists-no-folder-again
  Scenario: Reading a photo in a folder the serve has listed lists no folder again
    Given a Drive whose My files holds 5000 photos "Photos/2024/IMG_0001.jpg" to "Photos/2024/IMG_5000.jpg"
    When the user lists "Photos/2024"
    And the user reads "Photos/2024/IMG_0042.jpg"
    Then the read gives the photo's content, and the Drive listed "Photos/2024" once

  @id:a-restarted-serve-lists-a-large-folder-without-loading-its-nodes
  Scenario: A restarted serve lists a large folder it listed before without loading its nodes
    Given a Drive whose My files holds 5000 photos "Photos/2024/IMG_0001.jpg" to "Photos/2024/IMG_5000.jpg"
    When the user lists "Photos/2024"
    And the serve restarts
    And the user lists "Photos/2024" again
    Then the last listing shows 5000 files, and the Drive loaded 5000 nodes in all

  @id:a-restarted-serve-lists-names-with-accents-and-emoji-without-loading-their-nodes
  Scenario: A restarted serve lists names with accents and an emoji it listed before without loading their nodes
    Given a Drive whose My files holds the file "Photos/Été 🌞.jpg" containing "sun"
    And the Drive's My files holds the file "Photos/plain.jpg" containing "plain"
    When the user lists "Photos"
    And the serve restarts
    And the user lists "Photos" again
    Then the listing shows exactly:
      | name       | kind | size |
      | Été 🌞.jpg | file | 3    |
      | plain.jpg  | file | 5    |
    And the Drive loaded the nodes of "Photos/Été 🌞.jpg" and "Photos/plain.jpg" once each in all

  @id:a-restarted-serve-lists-a-name-with-a-backslash-without-loading-its-node
  Scenario: A restarted serve lists a name with a backslash it listed before without loading its node
    Given a Drive whose My files holds the file "Photos/back\slash.jpg" containing "slash"
    And the Drive's My files holds the file "Photos/plain.jpg" containing "plain"
    When the user lists "Photos"
    And the serve restarts
    And the user lists "Photos" again
    Then the listing shows exactly:
      | name            | kind | size |
      | back\\slash.jpg | file | 5    |
      | plain.jpg       | file | 5    |
    And the Drive loaded the nodes of "Photos/back\slash.jpg" and "Photos/plain.jpg" once each in all

  @id:a-serve-whose-saved-listings-are-damaged-lists-the-folder-from-the-drive-again
  Scenario: A serve whose saved listings file is damaged lists the folder from the Drive again
    Given a Drive whose My files holds 3 photos "Photos/2024/IMG_0001.jpg" to "Photos/2024/IMG_0003.jpg"
    When the user lists "Photos/2024"
    And the serve stops, its saved listings file is damaged, and the serve starts again
    And the user lists "Photos/2024" again
    Then the last listing shows 3 files, and the Drive loaded 6 nodes in all

  @id:writing-into-a-listed-folder-lists-it-no-more
  Scenario: Writing photos into a large folder the serve has listed lists the folder no more
    Given a Drive whose My files holds 5000 photos "Photos/2024/IMG_0001.jpg" to "Photos/2024/IMG_5000.jpg"
    When the user lists "Photos/2024"
    And the user writes "a new photo" to "Photos/2024/NEW_0001.jpg"
    And the user writes "another new photo" to "Photos/2024/NEW_0002.jpg"
    And the user lists "Photos/2024" again
    Then the last listing shows 5002 files, and the Drive listed "Photos/2024" once and loaded 5000 nodes in all

  @id:a-written-folder-is-not-listed-again-after-the-next-events
  Scenario: Writing a photo into a large listed folder lists it no more, after the serve reads the Drive's events
    Given a Drive whose My files holds 5000 photos "Photos/2024/IMG_0001.jpg" to "Photos/2024/IMG_5000.jpg"
    When the user lists "Photos/2024"
    And the user writes "a new photo" to "Photos/2024/NEW_0001.jpg"
    And the serve reads the Drive's events
    And the user lists "Photos/2024" again
    Then the last listing shows 5001 files, and the Drive listed "Photos/2024" once and loaded 5000 nodes in all

  @id:a-killed-serve-lists-a-large-folder-without-loading-its-nodes
  Scenario: A serve that was killed lists a large folder it listed six minutes before without loading its nodes
    Given a Drive whose My files holds 5000 photos "Photos/2024/IMG_0001.jpg" to "Photos/2024/IMG_5000.jpg"
    When the user lists "Photos/2024"
    And 6 minutes pass
    And the serve is killed and starts again
    And the user lists "Photos/2024" again
    Then the last listing shows 5000 files, and the Drive loaded 5000 nodes in all

  @id:each-save-of-the-listings-logs-its-size-and-duration
  Scenario: Each save of the listings logs how many bytes it wrote and how long it took
    Given a Drive whose My files holds 5000 photos "Photos/2024/IMG_0001.jpg" to "Photos/2024/IMG_5000.jpg"
    When the user lists "Photos/2024"
    And 6 minutes pass
    Then the serve logged each save of the listings with the bytes it wrote and the milliseconds it took, and the last save's bytes are the size of the saved listings file
