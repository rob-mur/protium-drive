// The Whens: what the user, another client of the Drive, and time do. Each acts and records
// through the World, and asserts nothing.
import { When } from "@cucumber/cucumber";

import { holdsContaining } from "./claims.ts";
import type { DriveWorld } from "./world.ts";

// --- the user's account -------------------------------------------------------------------

When(/^the user signs out$/, async function (this: DriveWorld) {
  await this.signOut();
});

When(/^the user signs in$/, async function (this: DriveWorld) {
  await this.signInAgain();
});

When(/^the user tries to sign in again$/, async function (this: DriveWorld) {
  await this.trySigningIn();
});

When(/^the user signs in after the first sign-in link times out$/, async function (this: DriveWorld) {
  await this.signInThroughTimeouts(1, true);
});

When(/^the user starts signing in, and (\d+) sign-in links time out unapproved$/, async function (this: DriveWorld, links: string) {
  await this.signInThroughTimeouts(Number(links), false);
});

When(/^the user asks for the sign-in status$/, async function (this: DriveWorld) {
  await this.askStatus();
});

// --- the serve ------------------------------------------------------------------------------

When(/^the user starts the serve$/, async function (this: DriveWorld) {
  await this.startServe();
});

When(/^the user starts the serve on "([^"]*)"$/, async function (this: DriveWorld, host: string) {
  await this.startServe(host);
});

When(/^the access token expires$/, async function (this: DriveWorld) {
  await this.expireAccessToken();
});

// --- a WebDAV client ------------------------------------------------------------------------

When(/^the user lists "([^"]*)"(?: again)?$/, async function (this: DriveWorld, path: string) {
  await this.list(path);
});

When(/^the user reads "([^"]*)"$/, async function (this: DriveWorld, path: string) {
  await this.read(path);
});

When(/^the user writes "([^"]*)" to "([^"]*)" while (\d+) minutes pass$/, async function (this: DriveWorld, content: string, path: string, minutes: string) {
  await this.writeWhileTimePasses(path, content, Number(minutes) * 60);
});

When(/^the user writes "([^"]*)" to "([^"]*)", then "([^"]*)" to "([^"]*)", while (\d+) minutes pass$/, async function (this: DriveWorld, waitingContent: string, waitingPath: string, content: string, path: string, minutes: string) {
  await this.writeBehindWhileTimePasses(waitingPath, waitingContent, path, content, Number(minutes) * 60);
});

When(/^the user writes "([^"]*)" to "([^"]*)" while it waits (\d+) minutes to start$/, async function (this: DriveWorld, content: string, path: string, minutes: string) {
  await this.writeWhileWaitingToStart(path, content, Number(minutes) * 60);
});

When(/^the user writes "([^"]*)" to "([^"]*)"$/, async function (this: DriveWorld, content: string, path: string) {
  await this.write(path, content);
});

When(/^the user makes the folder "([^"]*)"$/, async function (this: DriveWorld, path: string) {
  await this.makeFolder(path);
});

When(/^the user's WebDAV client moves "([^"]*)" onto the existing "([^"]*)" with Overwrite set to T$/, async function (this: DriveWorld, from: string, to: string) {
  await this.moveOverwriting(from, to);
});

// --- the migration -------------------------------------------------------------------------

When(/^the user migrates the node keys under "([^"]*)"$/, async function (this: DriveWorld, path: string) {
  await this.migrateNodeKeys(path);
});

When(/^the user starts a node-key migration without naming a folder$/, function (this: DriveWorld) {
  this.answer = this.runBinary(["migrate-node-keys", "--state-dir", this.dirs.state]);
});

// --- the rest of the world ------------------------------------------------------------------

When(/^another client adds the file "([^"]*)" containing "([^"]*)"$/, async function (this: DriveWorld, path: string, content: string) {
  await this.anotherClientAdds(path, content);
});

When(/^another client replaces the file "([^"]*)" with "([^"]*)"$/, async function (this: DriveWorld, path: string, content: string) {
  await this.anotherClientReplaces(path, content);
});

When(/^another client renames "([^"]*)" to "([^"]*)"$/, async function (this: DriveWorld, path: string, name: string) {
  await this.anotherClientRenames(path, name);
});

When(/^another client moves "([^"]*)" to the folder "([^"]*)"$/, async function (this: DriveWorld, path: string, folder: string) {
  await this.anotherClientMoves(path, folder);
});

When(/^another client trashes "([^"]*)"$/, async function (this: DriveWorld, path: string) {
  await this.anotherClientTrashes(path);
});

When(/^(?:the serve reads the Drive's events|the Drive's event scheduler calls the serve)$/, async function (this: DriveWorld) {
  await this.readEvents();
});

When(/^the serve starts and reads the Drive's events (\d+) times$/, async function (this: DriveWorld, times: string) {
  await this.readEvents(Number(times));
});

// --- the mount ------------------------------------------------------------------------------

When(/^the user reads the mounted file "([^"]*)"$/, async function (this: DriveWorld, path: string) {
  await this.readMountedFile(path);
});

When(/^the mount starts$/, async function (this: DriveWorld) {
  await this.startMount();
});

When(/^the user mounts the Drive at that folder$/, async function (this: DriveWorld) {
  await this.mountAtFolder();
});

When(/^the user writes "([^"]*)" to the mounted file "([^"]*)"$/, async function (this: DriveWorld, content: string, path: string) {
  await this.writeMountedFile(path, content);
});

When(/^the user truncates the mounted file "([^"]*)" to (\d+) bytes$/, async function (this: DriveWorld, path: string, size: string) {
  await this.truncateMountedFile(path, Number(size));
});

When(/^the user waits up to (\d+) seconds for the Drive to hold "([^"]*)" containing "([^"]*)"$/, async function (this: DriveWorld, seconds: string, path: string, text: string) {
  await this.waitForDrive(`"${path}" containing "${text}"`, (control) => holdsContaining(control, path, text), Number(seconds) * 1000);
});

When(/^the user lists the mounted folder "([^"]*)"$/, async function (this: DriveWorld, path: string) {
  await this.listMountedFolder(path);
});

When(/^the user starts the mount$/, async function (this: DriveWorld) {
  await this.ensureMounted();
});

When(
  /^the mount tries the upload of "([^"]*)" again while the rate-limit pause lasts, and then the (\d+) seconds of the pause pass$/,
  async function (this: DriveWorld, path: string, seconds: string) {
    await this.retryMountedUploadThroughPause(path, Number(seconds));
  },
);

When(/^the mount and every process it started are killed before the write reaches the Drive$/, async function (this: DriveWorld) {
  await this.killMountAndItsProcesses();
});

When(/^the mount is stopped before the write reaches the Drive$/, async function (this: DriveWorld) {
  await this.stopMount();
});

When(/^the user starts the mount again on (the same|another) port$/, async function (this: DriveWorld, port: string) {
  await this.mountAgain(port === "the same" ? "same" : "another");
});

When(/^the mount's file cache is emptied$/, function (this: DriveWorld) {
  this.emptyMountCache();
});

When(/^the mount is stopped$/, async function (this: DriveWorld) {
  await this.stopMount();
});

When(/^the user deletes the mounted file "([^"]*)"$/, async function (this: DriveWorld, path: string) {
  await this.deleteMountedFile(path);
});

When(/^the user deletes the mounted folder "([^"]*)" and everything in it$/, async function (this: DriveWorld, path: string) {
  await this.deleteMountedFolder(path);
});

When(
  /^the user deletes the mounted file "([^"]*)", and lists the mounted folder "([^"]*)" before its trash goes to the Drive$/,
  async function (this: DriveWorld, path: string, folder: string) {
    await this.deleteMountedFileThenListFolder(path, folder);
  },
);

When(
  /^the trash of "([^"]*)" is sent while the rate-limit pause lasts, and then the (\d+) seconds of the pause pass$/,
  async function (this: DriveWorld, path: string, seconds: string) {
    await this.waitForTrashSentThroughPause(path, Number(seconds));
  },
);

When(/^the trash of "([^"]*)" reaches the Drive$/, async function (this: DriveWorld, path: string) {
  await this.waitForTrashToReachDrive(path);
});

When(/^the user (?:renames|moves) the mounted file "([^"]*)" to "([^"]*)"$/, async function (this: DriveWorld, from: string, to: string) {
  await this.moveMounted(from, to);
});

When(/^the user makes the mounted folder "([^"]*)"$/, async function (this: DriveWorld, path: string) {
  await this.makeMountedFolder(path);
});
