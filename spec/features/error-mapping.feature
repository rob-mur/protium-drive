@capability:error-mapping
Feature: Drive failures reach the client as HTTP statuses

  @id:a-drive-server-error-reaches-the-user-as-a-bad-gateway
  Scenario: A Drive server error reaches the user as a bad gateway
    Given a Drive whose My files holds the file "Photos/beach.jpg" containing "sand and sea"
    And the Drive answers the next listing of "Photos" with a server error
    When the user lists "Photos"
    Then the listing fails as a bad gateway

  @id:a-file-that-fails-verification-reaches-the-user-as-a-bad-gateway
  Scenario: A file that fails its integrity check reaches the user as a bad gateway
    Given a Drive whose My files holds the file "Photos/beach.jpg" containing "sand and sea"
    And the file "Photos/beach.jpg" fails its integrity check
    When the user reads "Photos/beach.jpg"
    Then the read fails as a bad gateway saying the data failed verification

  @id:an-unreachable-drive-reaches-the-user-as-unavailable
  Scenario: A Drive out of reach reaches the user as unavailable
    Given a Drive whose My files holds the file "Photos/beach.jpg" containing "sand and sea"
    And the Drive cannot be reached for the next listing of "Photos"
    When the user lists "Photos"
    Then the listing fails as unavailable, to retry after 10 seconds

  @id:a-name-clash-on-upload-reaches-the-user-as-a-conflict
  Scenario: A name clash on an upload reaches the user as a conflict
    Given a Drive whose My files holds the folder "Photos"
    And the Drive refuses the next upload into "Photos" because the name exists
    When the user writes "sand and sea" to "Photos/beach.jpg"
    Then the write fails as a conflict

  @id:an-upload-that-moves-no-bytes-reaches-the-user-as-a-gateway-timeout
  Scenario: An upload that moves no bytes reaches the user as a gateway timeout, and frees its place
    Given a Drive whose My files holds the folder "Photos"
    And the next upload into "Photos" stops moving bytes
    When the user writes "sand and sea" to "Photos/beach.jpg" while 10 minutes pass
    And the user writes "sand and sea" to "Photos/beach.jpg"
    Then the first write fails as a gateway timeout, and the second one succeeds

  @id:an-upload-that-waits-too-long-to-start-reaches-the-user-as-a-gateway-timeout
  Scenario: An upload that waits too long to start reaches the user as a gateway timeout
    Given a Drive whose My files holds the folder "Photos"
    And the next upload into "Photos" waits for its turn to start
    When the user writes "sand and sea" to "Photos/beach.jpg" while it waits 10 minutes to start
    And the user writes "sand and sea" to "Photos/beach.jpg"
    Then the first write fails as a gateway timeout, and the second one succeeds

  @id:an-upload-that-waits-behind-a-stalled-upload-starts-once-the-stalled-one-is-aborted
  Scenario: An upload that waits behind a stalled upload starts once the stalled one is aborted
    Given a Drive whose My files holds the folder "Photos"
    And the next upload into "Photos/dunes.jpg" waits until another upload ends
    And the next upload into "Photos/beach.jpg" stops moving bytes
    When the user writes "sand dunes" to "Photos/dunes.jpg", then "sand and sea" to "Photos/beach.jpg", while 10 minutes pass
    Then the write to "Photos/beach.jpg" fails as a gateway timeout, and the write to "Photos/dunes.jpg" succeeds

  @id:an-upload-that-stops-moving-bytes-is-not-aborted-before-the-stall-time
  Scenario: An upload that stops moving bytes is not aborted before 4 minutes pass
    Given a Drive whose My files holds the folder "Photos"
    And the next upload into "Photos" stops moving bytes
    When the user writes "sand and sea" to "Photos/beach.jpg" while 3 minutes pass
    Then the write has not ended 10 seconds after the clock moved

  @id:a-slow-upload-that-still-moves-bytes-is-not-aborted
  Scenario: A slow upload that still moves bytes is not aborted
    Given a Drive whose My files holds the folder "Photos"
    And the next upload into "Photos" moves a tenth of its bytes each minute
    When the user writes "sand and sea" to "Photos/beach.jpg" while 10 minutes pass
    Then within 10 seconds the Drive holds "Photos/beach.jpg" containing "sand and sea"

  @id:an-upload-refused-for-full-storage-reaches-the-user-as-insufficient-storage
  Scenario: An upload the Drive refuses because the storage is full reaches the user as insufficient storage, and the serve says why
    Given a Drive whose My files holds the folder "Photos"
    And the Drive refuses the next upload into "Photos" because the storage is full
    When the user writes "sand and sea" to "Photos/beach.jpg"
    Then the write fails as insufficient storage, saying the Proton storage is full
    And the serve logged one warning that names "Photos/beach.jpg"
    And the serve warned that the Proton storage is full, naming "Photos/beach.jpg"
    And the Drive holds no part of "Photos/beach.jpg"

  @id:a-change-refused-for-full-storage-reaches-the-user-as-insufficient-storage
  Scenario: A change to a file that the Drive refuses because the storage is full reaches the user as insufficient storage, and the file keeps its earlier revision
    Given a Drive whose My files holds the file "Photos/beach.jpg" containing "sand and sea"
    And the Drive refuses the next upload into "Photos/beach.jpg" because the storage is full
    When the user writes "sand and snow" to "Photos/beach.jpg"
    Then the write fails as insufficient storage, saying the Proton storage is full
    And the Drive keeps "Photos/beach.jpg" as the node it was, with its one revision "sand and sea" still the active one

  @id:an-upload-too-large-for-the-plan-reaches-the-user-as-content-too-large
  Scenario: An upload the Drive refuses because the file is larger than the plan allows reaches the user as content too large, and the serve says why
    Given a Drive whose My files holds the folder "Photos"
    And the Drive refuses the next upload into "Photos" because the file is larger than the plan allows
    When the user writes "sand and sea" to "Photos/beach.jpg"
    Then the write fails as content too large, saying the file is larger than the Proton plan allows
    And the serve logged one warning that names "Photos/beach.jpg"
    And the serve warned that the Drive refused "Photos/beach.jpg" with code 200003, saying "the file is larger than the plan allows"
    And the Drive holds no part of "Photos/beach.jpg"

  @id:an-upload-into-a-full-folder-reaches-the-user-as-a-bad-request
  Scenario: An upload the Drive refuses because the folder is full reaches the user as a bad request, and the serve says why
    Given a Drive whose My files holds the folder "Photos"
    And the Drive refuses the next upload into "Photos" because the folder is full
    When the user writes "sand and sea" to "Photos/beach.jpg"
    Then the write fails as a bad request, saying "the folder is full"
    And the serve logged one warning that names "Photos/beach.jpg"
    And the serve warned that the Drive refused "Photos/beach.jpg" with code 200300, saying "the folder is full"

  @id:a-new-folder-in-a-full-folder-reaches-the-user-as-a-bad-request
  Scenario: A new folder the Drive refuses because its parent is full reaches the user as a bad request, and the serve says why
    Given a Drive whose My files holds the folder "Photos"
    And the Drive refuses the next new folder in "Photos" because the folder is full
    When the user makes the folder "Photos/Trips"
    Then making the folder fails as a bad request, saying "the folder is full"
    And the serve logged one warning that names "Photos/Trips"
    And the serve warned that the Drive refused "Photos/Trips" with code 200300, saying "the folder is full"

  # Red on main: the serve logs a second rate-limit warning for the try the pause refuses (#293).
  @id:an-upload-through-the-mount-that-the-drive-rate-limits-reaches-the-drive-once-after-the-pause
  Scenario: An upload through the mount that the Drive rate-limits waits out the pause, then reaches the Drive once
    Given a Drive whose My files holds the folder "Photos"
    And the Drive rate-limits the next upload into "Photos"
    And the user mounts the Drive at a folder
    When the user writes "sand and snow" to the mounted file "Photos/new.jpg"
    And the mount tries the upload of "Photos/new.jpg" again while the rate-limit pause lasts, and then the 30 seconds of the pause pass
    Then the Drive was asked for no uploader of "Photos/new.jpg" during the pause
    And within 90 seconds the Drive holds "Photos/new.jpg" containing "sand and snow"
    And within 90 seconds the mount's latest count of pending uploads is "0 uploads pending"
    And the Drive was asked for 2 uploaders and no revision uploader
    And the serve logged one rate-limit warning
