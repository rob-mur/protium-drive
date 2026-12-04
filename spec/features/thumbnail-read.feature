@capability:range-read
Feature: Reading the head, the tail and the middle of a file, as a thumbnailer does

  A thumbnailer or a media probe that opens a video reads its first bytes, then its last bytes,
  then seeks into the middle. Proton serves a file one 4 MiB block at a time, and each block takes
  a while to come. When the serve fetches the last block at the same time as the first, and keeps
  it, the read of the tail does not wait for the Drive again, and the three reads cost two block
  fetches, not three.

  @id:a-read-of-the-head-the-tail-and-the-middle-of-a-file-waits-for-two-blocks-not-three
  Scenario: Reads of the head, the tail and the middle of a 20 MiB file, one after the other, wait for two block fetches, not three
    Given the Drive's My files holds the 20 MiB file "Videos/holiday.mkv"
    And the Drive takes 4 seconds to give each 4 MiB block a read of a file fetches
    When the user reads 65536 bytes of "Videos/holiday.mkv" from its first byte, then from 65536 bytes before its end, then from byte 10485760
    Then each of the three reads gives exactly those bytes of the file, and the three reads took 11 seconds or less in all
